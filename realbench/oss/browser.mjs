import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const observationMs = 3000;

const types = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.json': 'application/json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain',
};

export async function launchChrome() {
  const require = createRequire(import.meta.url);
  const local = require.resolve.paths('playwright').find(dir => existsSync(join(dir, 'playwright')));
  const { chromium } = process.env.FLOW_PLAYWRIGHT ? await import(process.env.FLOW_PLAYWRIGHT)
    : require(local ? 'playwright' : join(homedir(), '.local/lib/node_modules/playwright'));
  return chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
  });
}

export async function isolatedPage(browser, url, { userAgent, blocked = new Set() } = {}) {
  const { origin } = new URL(url);
  const context = await browser.newContext({ serviceWorkers: 'block', userAgent });
  context.setDefaultTimeout(10_000);
  await context.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin === origin) return route.continue();
    blocked.add(target.origin);
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket(/.*/, socket => {
    const target = new URL(socket.url());
    if (target.origin === origin.replace(/^http/, 'ws')) {
      socket.connectToServer();
    } else {
      blocked.add(target.origin);
      return socket.close();
    }
  });
  return context.newPage();
}

export async function bundleShell(browser, template, css) {
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block' });
  try {
    // Parse the template without executing source scripts or fetching resources.
    return await page.evaluate(({ template, css }) => {
      const doc = new DOMParser().parseFromString(template, 'text/html');
      for (const tag of doc.querySelectorAll('script[src], script[type="module"], link[rel="modulepreload"]')) {
        tag.remove();
      }
      if (css && !doc.querySelector('link[href="bundle.css"]')) {
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = 'bundle.css';
        doc.head.append(link);
      }
      const script = doc.createElement('script');
      script.type = 'module';
      script.src = 'bundle.js';
      doc.body.append(script);
      return '<!doctype html>' + doc.documentElement.outerHTML;
    }, { template, css });
  } finally {
    await page.close();
  }
}

export function startServer(files, html, id) {
  // Requests can only select bytes from this build, never a filesystem path.
  const server = createServer((request, response) => {
    let name;
    try {
      name = decodeURIComponent(request.url.split('?')[0].slice(1)) || html;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const document = request.headers['sec-fetch-dest'] === 'document';
    const navigation = ['GET', 'HEAD'].includes(request.method) && !files.has(name);
    if (navigation && id === 'takenote' && name === 'app' && document) {
      name = html;
    }
    if (navigation && id === 'actual' && !extname(name) && !name.split('/').includes('..') &&
      (document || !request.headers['sec-fetch-dest'] || request.headers['sec-fetch-dest'] === 'empty')) {
      name = html;
    }
    if (!files.has(name)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': types[extname(name).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      ...(id === 'actual' && {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }),
    }).end(files.get(name));
  });
  return server.listen(0, '127.0.0.1');
}

export function trackAssets(page, origin, { requireStyles = false } = {}) {
  const networkErrors = new Set();
  const missingAssets = new Set();
  function networkError(request, status) {
    const target = new URL(request.url());
    if (target.origin !== origin) return;
    const type = request.resourceType();
    const message = `${status} ${type} ${target.pathname}`;
    networkErrors.add(message);
    if (status === 'net::ERR_ABORTED' && !(requireStyles && type === 'stylesheet')) return;
    if (['document', 'script', 'stylesheet'].includes(type) || target.pathname.endsWith('.wasm')) {
      missingAssets.add(message);
    }
  }
  page.context().on('response', response => {
    if (response.status() >= 400) networkError(response.request(), response.status());
  });
  page.context().on('requestfailed', request => networkError(request, request.failure()?.errorText));
  return { networkErrors, missingAssets };
}

export async function verifyOutput(browser, files, html, verify, id) {
  const blocked = new Set();
  const initial = new Set();
  const lazy = new Set();
  const errors = new Set();
  const consoleErrors = new Set();
  let assets;
  const server = startServer(files, html, id);
  let page, timer, loaded = false, interactionPassed = false, failure = null;
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = html === 'index.html' ? `${origin}/` : `${origin}/${html.split('/').map(encodeURIComponent).join('/')}`;
    page = await isolatedPage(browser, url, { blocked, userAgent: id === 'actual' ? 'playwright' : undefined });
    page.on('pageerror', error => errors.add(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.add(message.text().slice(0, 500));
    });
    assets = trackAssets(page, origin);
    page.on('load', () => { loaded = true; });
    page.context().on('request', request => {
      const target = new URL(request.url());
      if (target.origin !== origin) return;
      let name;
      try {
        name = decodeURIComponent(target.pathname.slice(1)) || html;
      } catch {
        return; // The server rejects malformed paths.
      }
      if (!files.has(name) && request.isNavigationRequest() &&
        ((id === 'takenote' && name === 'app') || (id === 'actual' && !extname(name)))) name = html;
      if (files.has(name) && !initial.has(name)) (loaded ? lazy : initial).add(name);
    });
    await Promise.race([
      verify({ page, url }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Verification exceeded 60 seconds')), 60_000);
      }),
    ]);
    await page.waitForLoadState('load');
    if (!initial.has(html)) throw new Error('Verifier did not open the build page');
    interactionPassed = true;
    await delay(observationMs);
    if (errors.size) throw new Error([...errors].join('\n'));
    if (assets.missingAssets.size) throw new Error(`Missing required assets: ${[...assets.missingAssets].join(', ')}`);
  } catch (error) {
    failure = String(error?.message ?? error);
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    await page?.context().close();
  }
  return {
    initial, lazy, interactionPassed, observationMs, failure, blockedOrigins: [...blocked],
    pageErrors: [...errors], consoleErrors: [...consoleErrors].slice(0, 10),
    networkErrors: Array.from(assets?.networkErrors ?? []), missingAssets: Array.from(assets?.missingAssets ?? []),
  };
}
