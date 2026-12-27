import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { settings } from './index.mjs';
import { compiler, closeCompiler } from './compiler.mjs';
import { configure } from './current.mjs';
import { copyPublic } from '../build.mjs';

const host = '127.0.0.1';
export const devTools = ['vite', 'webpack', 'rspack'];

function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'UNSUPPORTED' });
}

export async function startDev({ root, prepared, tool }) {
  if (!devTools.includes(tool)) {
    unsupported(`${tool}: no integrated browser reload or HMR adapter in this lane`);
  }
  const entry = resolve(root, prepared.entry);
  if (relative(root, entry).startsWith('../')) unsupported('Dev entry is outside the disposable project root');
  const template = prepared.html ? readFileSync(resolve(root, prepared.html), 'utf8')
    : '<!doctype html><html><head></head><body><div id="root"></div></body></html>';
  const config = settings({ ...prepared, root, tool, entry, mode: 'development', outdir: join(root, 'dist') });
  const metadata = prepared.current ? configure(config, prepared, true) : {};
  const outdir = config.current?.workers.length ? mkdtempSync(join(root, '.realbench-workers-')) : null;
  const cleanup = () => {
    if (outdir) rmSync(outdir, { recursive: true, force: true });
  };
  try {
    if (outdir) {
      if (prepared.publicDir) copyPublic(root, prepared.publicDir, outdir);
      config.current.publicDir = outdir;
    }
    const server = tool === 'rspack' ? await isolatedCompiler(config, template) : await localServer(config, template);
    return { ...metadata, ...server, async close() {
      try { await server.close(); } finally { cleanup(); }
    } };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function prepareWorkers(config) {
  if (config.current?.workers.length) {
    const { buildWorkers } = await import('./build.mjs');
    await buildWorkers({ ...config, outdir: config.current.publicDir });
  }
}

async function localServer(config, template) {
  await prepareWorkers(config);
  let errors = '';
  const record = message => { errors = `${errors}${message}\n`.slice(-8192); };
  const start = config.tool === 'vite' ? startVite : startCompiler;
  const { server, close } = await start(config, template, record);
  return { url: `http://${host}:${server.address().port}/`, close, diagnostics: () => errors };
}

// A native compiler panic must not abort the rest of the browser matrix.
async function isolatedCompiler(config, template) {
  const child = fork(import.meta.filename, [], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const ready = Promise.withResolvers();
  let errors = '', stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-8192); });
  child.on('message', message => {
    if (message.url) ready.resolve(message.url);
    if (message.diagnostic) errors = `${errors}${message.diagnostic}\n`.slice(-8192);
  });
  child.once('error', ready.reject);
  const closed = new Promise(resolve => child.once('exit', (code, signal) => {
    const error = new Error(`Rspack dev exited (${signal ?? code}): ${stderr}`);
    error.code = 'DEV_SERVER_EXIT';
    ready.reject(error);
    resolve(code === 0 ? null : error);
  }));
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  child.send({ config, template });
  const url = await ready.promise.finally(() => clearTimeout(timeout));
  return {
    url, diagnostics: () => errors,
    async close() {
      if (child.connected) child.disconnect();
      const error = await closed;
      if (error) throw error;
    },
  };
}

if (import.meta.main && process.send) {
  process.once('message', async ({ config, template }) => {
    await prepareWorkers(config);
    const { server, close } = await startCompiler(config, template, diagnostic => {
      if (process.connected) process.send({ diagnostic });
    });
    process.once('disconnect', close);
    process.send({ url: `http://${host}:${server.address().port}/` });
  });
}

function headers(current) {
  return current?.isolate ? {
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
  } : {};
}

async function startVite(config, template, record) {
  const { root, entry, alias, define, current } = config;
  const { createServer, createLogger } = await import('vite');
  const logger = createLogger('error');
  logger.error = record;
  const src = relative(root, entry).split('/').map(encodeURIComponent).join('/');
  const script = `<script type="module" src="/${src}"></script>`;
  const html = /<\/body>/i.test(template) ? template.replace(/<\/body>/i, `${script}</body>`) : template + script;
  const plugins = [{
    name: 'realbench-html',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = req.url.split('?')[0];
        const navigation = current?.spa && req.headers.accept?.includes('text/html') && !path.split('/').at(-1).includes('.');
        if (!navigation && path !== '/' && path !== '/index.html') return next();
        try {
          const page = await server.transformIndexHtml('/index.html', html);
          for (const [name, value] of Object.entries(headers(current))) res.setHeader(name, value);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(page);
        } catch (error) {
          next(error);
        }
      });
    },
  }];
  if (current) plugins.push(...(await import('./transforms.mjs')).rollPlugins(config));
  if (!current?.solid && createRequire(entry).resolve.paths('react').some(dir => existsSync(join(dir, 'react/package.json')))) {
    const { default: react } = await import('@vitejs/plugin-react');
    plugins.push(react());
  }
  const cacheDir = mkdtempSync(join(root, '.realbench-vite-'));
  let vite;
  async function close() {
    try {
      await vite?.close();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  try {
    vite = await createServer({
      root, cacheDir, plugins, define, customLogger: logger,
      resolve: { alias, ...(current && { conditions: ['module', 'browser', 'development', ...current.conditions] }) },
      configFile: false, envDir: false, publicDir: current?.publicDir ?? false, css: { postcss: { plugins: [] } },
      optimizeDeps: { entries: [entry], ...(current?.jsAsJsx && { rolldownOptions: { moduleTypes: { '.js': 'jsx' } } }) },
      server: { host, port: 0, strictPort: true, open: false, headers: headers(current) },
    });
    await vite.listen();
    return { server: vite.httpServer, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function startCompiler(config, template, record) {
  const rspack = config.tool === 'rspack';
  const Server = rspack ? (await import('@rspack/dev-server')).RspackDevServer
    : (await import('webpack-dev-server')).default;
  const Html = rspack ? (await import('@rspack/core')).HtmlRspackPlugin
    : (await import('html-webpack-plugin')).default;
  const instance = await compiler(config, true, [new Html({ templateContent: template })]);
  let dev;
  async function close() {
    try {
      await dev?.stop();
    } finally {
      await closeCompiler(instance);
    }
  }
  try {
    instance.hooks.failed.tap('RealBench', error => record(error.message));
    instance.hooks.done.tap('RealBench', stats => {
      if (stats.hasErrors()) record(stats.toString('errors-only'));
    });
    dev = new Server({
      host, port: 0, hot: true, open: false, setupExitSignals: false,
      static: config.current?.publicDir ? { directory: config.current.publicDir, watch: false } : false,
      historyApiFallback: Boolean(config.current?.spa), headers: headers(config.current),
      devMiddleware: { publicPath: '/', stats: 'none' },
    }, instance);
    await dev.start();
    return { server: dev.server, close };
  } catch (error) {
    await close();
    throw error;
  }
}
