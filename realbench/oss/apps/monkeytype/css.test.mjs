import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { isolatedPage, launchChrome, startServer } from '../../browser.mjs';
import { prepareMonkeytypeCss } from './css.mjs';

const installed = process.env.MONKEYTYPE_CSS_ROOT;

test('Monkeytype template loads three compiled sheets, app utilities and local fonts', {
  skip: !installed && 'Set MONKEYTYPE_CSS_ROOT to an installed Monkeytype fixture',
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'monkeytype-styles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const frontend = join(root, 'frontend');
  const fixture = resolve(installed, 'frontend');
  mkdirSync(frontend);
  cpSync(join(fixture, 'src'), join(frontend, 'src'), { recursive: true });
  symlinkSync(join(fixture, 'node_modules'), join(frontend, 'node_modules'), 'dir');
  const output = join(frontend, 'static');
  for (const folder of ['webfonts', 'images/caret', 'images/favicon']) {
    cpSync(join(fixture, 'static', folder), join(output, folder), { recursive: true });
  }
  await prepareMonkeytypeCss(root);
  const app = createRequire(join(frontend, 'package.json'));
  const parse = createRequire(app.resolve('autoprefixer'))('postcss-value-parser');
  const files = new Map([['index.html', readFileSync(join(frontend, 'src/realbench.html'))]]);
  files.set('images/favicon/favicon.ico', readFileSync(join(output, 'images/favicon/favicon.ico')));
  const sheets = ['styles/index.css', 'styles/tailwind.css', 'styles/vendor.css'];
  for (const name of sheets) {
    const css = readFileSync(join(output, name), 'utf8');
    files.set(name, css);
    const ast = app('postcss').parse(css);
    ast.walkAtRules('import', rule => assert.fail(`Unresolved import ${rule.params}`));
    ast.walkDecls(decl => {
      if (!decl.value.includes('url(')) return;
      parse(decl.value).walk(node => {
        if (node.type !== 'function' || node.value !== 'url') return;
        const ref = node.nodes[0].value;
        if (ref.startsWith('data:')) return;
        const url = new URL(ref, `http://localhost/${name}`);
        assert.equal(url.origin, 'http://localhost');
        const path = decodeURIComponent(url.pathname.slice(1));
        files.set(path, readFileSync(join(output, path)));
      });
    });
  }
  assert.match(files.get('styles/vendor.css'), /@layer normalize\b/);
  assert.match(files.get('styles/vendor.css'), /\.ss-main\b/);
  assert.match(files.get('styles/vendor.css'), /data-balloon-pos/);
  const server = startServer(files, 'index.html', 'monkeytype');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await launchChrome();
  t.after(() => browser.close());
  const page = await isolatedPage(browser, url);
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const probe = document.createElement('div');
    probe.className = 'content-grid theme-bubbles fas';
    for (const color of ['main', 'sub', 'text', 'bg']) probe.style.setProperty(`--bubble-${color}`, 'red');
    document.body.append(probe);
    const style = getComputedStyle(probe);
    const icons = await document.fonts.load('900 16px "Font Awesome"');
    const text = await document.fonts.load('16px "Roboto Mono"');
    return {
      links: [...document.querySelectorAll('link[rel=stylesheet]')].map(link =>
        link.sheet?.cssRules.length ? link.getAttribute('href') : null),
      layout: style.display, bubbles: style.backgroundImage, font: style.fontFamily,
      loaded: icons.length > 0 && text.length > 0,
    };
  });
  assert.deepEqual(result.links, sheets);
  assert.equal(result.layout, 'grid');
  assert.match(result.bubbles, /radial-gradient/);
  assert.match(result.font, /Font Awesome/);
  assert.equal(result.loaded, true);
});
