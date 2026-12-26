import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startDev } from './dev.mjs';
import { command, versions, warm } from './index.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'realbench smoke-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'main.tsx');
  const html = join(root, 'template.html');
  const outdir = join(root, 'dist');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'node_modules/react'), { recursive: true });
  writeFileSync(join(root, 'node_modules/react/package.json'), '{"name":"react","version":"1.0.0"}');
  for (const name of ['jsx-runtime', 'jsx-dev-runtime']) {
    writeFileSync(join(root, `node_modules/react/${name}.js`),
      'export function jsx(_, props) { return props.children; } export const jsxDEV = jsx;');
  }
  writeFileSync(html, '<!doctype html><html><head><title>Fixture</title></head><body><main></main></body></html>');
  writeFileSync(join(root, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@src/*":["./src/*"]}}}');
  writeFileSync(join(root, 'src/value.ts'), 'export const label: string = "first-label";');
  writeFileSync(join(root, 'app.css'), '@import "./src/theme.css";\nmain { display: block; }');
  writeFileSync(join(root, 'src/theme.css'), 'main { background: url("./mark.svg"); }');
  writeFileSync(join(root, 'src/mark.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(entry, `import './app.css';
import mark from './src/mark.svg';
import { label } from '@src/value';
console.log(<span>{label}</span>, mark, process.env.NODE_ENV, __NAME__);
`);
  return { root, entry, outdir, html, aliases: { '@src': 'src' }, defines: { __NAME__: '"smoke app"' } };
}

for (const tool of Object.keys(versions)) {
  const binary = process.env[tool.toUpperCase()];
  const skip = tool.startsWith('vein') && !binary ? `Set ${tool.toUpperCase()} to the release binary` : false;
  for (const mode of ['development', 'production']) {
    test(`${tool} ${mode} build`, { skip }, async t => {
      const options = fixture(t);
      const { cmd, args, env, cwd, html } = await command({
        ...options, mode, tool, [tool]: binary && resolve(binary),
      });
      if (cmd !== process.execPath && mode === 'development') {
        const version = spawnSync(cmd, ['--version'], { cwd, env, encoding: 'utf8' });
        if (version.error) throw version.error;
        assert.equal(version.status, 0, version.stderr);
        assert.equal(version.stdout.trim().replace(/^vein /, ''), versions[tool]);
      }
      const result = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const read = path => readFileSync(join(options.outdir, path), 'utf8');
      const js = read('bundle.js');
      assert.ok(js.includes('first-label') && js.includes('smoke app') && js.includes(mode));
      assert.ok(!js.includes('process.env.NODE_ENV'));
      const css = read('bundle.css');
      assert.match(css, /display:\s*block/);
      assert.match(css, /background[^;]*url\(/);
      assert.doesNotMatch(css, /@import/);
      const files = readdirSync(options.outdir, { recursive: true });
      assert.ok(files.some(file => file.endsWith('.svg')));
      assert.ok(!files.some(file => file.endsWith('.map')));
      if (html) assert.match(read(html), /<title>Fixture<\/title>/);
    });
  }
}

for (const tool of ['esbuild', 'webpack', 'rspack']) {
  test(`${tool} persistent build sees edits`, async t => {
    const options = fixture(t);
    const session = await warm({ ...options, mode: 'development', tool });
    t.after(() => session.close());
    const js = () => readFileSync(join(options.outdir, 'bundle.js'), 'utf8');
    await session.rebuild();
    assert.match(js(), /first-label/);
    const file = join(options.root, 'src/value.ts');
    writeFileSync(file, 'export const label = "edited-label";');
    await session.rebuild({ modifiedFiles: new Set([file]) });
    assert.match(js(), /edited-label/);
    assert.doesNotMatch(js(), /first-label/);
  });
}

for (const tool of ['webpack', 'rspack']) {
  test(`${tool} supports default CSS Modules and extensionless lazy imports in ESM`, async t => {
    const { root, outdir } = fixture(t);
    const entry = join(root, 'index.js');
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(entry, `import styles from './main.module.css';
console.log(styles.container);
globalThis.load = () => import('./src/value');`);
    writeFileSync(join(root, 'main.module.css'), '.container { color: blue; }');
    const session = await warm({ tool, entry, root, outdir, mode: 'production' });
    t.after(() => session.close());
    await session.rebuild();
    const css = readFileSync(join(outdir, 'bundle.css'), 'utf8');
    const name = /\.([\w-]+)\s*\{/.exec(css)?.[1];
    assert.ok(name && readFileSync(join(outdir, 'bundle.js'), 'utf8').includes(name), css);
    assert.ok(readdirSync(outdir).some(file => file.endsWith('.js') && file !== 'bundle.js'));
  });
}

test('no simulated reload for build-only adapters', async () => {
  await assert.rejects(startDev({ tool: 'esbuild' }), { code: 'UNSUPPORTED' });
});

for (const tool of ['vite', 'webpack', 'rspack']) {
  test(`${tool} serves custom HTML and recovers from a syntax error`, { timeout: 30000 }, async t => {
    const { root, entry, aliases, defines } = fixture(t);
    const prepared = { entry: 'main.tsx', html: 'template.html', aliases, defines };
    const { url, diagnostics, close } = await startDev({ root, prepared, tool });
    t.after(close);
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const html = await (await fetch(url)).text();
    assert.match(html, /<title>Fixture<\/title>/);
    const path = tool === 'vite' ? 'main.tsx' : 'bundle.js';
    assert.ok(html.includes(path), html.slice(0, 300));
    const get = async () => (await fetch(url + path)).text();
    const js = await get();
    assert.match(js, /development/, diagnostics());
    const globals = tool === 'vite' ? await (await fetch(url + '@vite/env')).text() : js;
    assert.match(globals, /smoke app/, diagnostics());
    assert.equal(diagnostics(), '');
    writeFileSync(entry, 'const broken = ;');
    for (let i = 0; i < 80 && !diagnostics(); i++) {
      await delay(75);
      if (tool === 'vite') await get();
    }
    assert.ok(diagnostics().includes('main.tsx'), diagnostics());
    writeFileSync(entry, 'console.log("recovered");');
    for (let i = 0; i < 80; i++) {
      await delay(75);
      if ((await get()).includes('recovered')) return;
    }
    assert.fail(`No corrected module: ${diagnostics()}`);
  });
}
