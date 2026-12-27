import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { command } from './index.mjs';
import { startDev } from './dev.mjs';

test('current Vein receives explicit aliases without changing historical commands', async () => {
  const root = import.meta.dirname;
  const options = { root, entry: join(root, 'main.js'), mode: 'production', outdir: join(root, 'dist'),
    aliases: { '@': 'web/src', path: 'node_modules/path-browserify' }, veinArgs: ['--condition', 'source'] };
  const spec = await command({ ...options, current: true, tool: 'vein', vein: '/vein' });
  assert.deepEqual(spec.args.slice(-6), ['--alias', `@=${root}/web/src`,
    '--alias', `path=${root}/node_modules/path-browserify`, ...options.veinArgs]);
  assert.equal(spec.execution, 'native');
  assert.equal(spec.comparable, true);
  const historical = await command({ ...options, tool: 'vein06', vein06: '/vein06' });
  assert.ok(!historical.args.includes('--alias') && !historical.args.includes('--condition'));
});

function app(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'current inputs-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'main.js');
  const outdir = join(root, 'out');
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public/asset.txt'), 'public asset');
  writeFileSync(join(root, 'font.woff2'), 'font data');
  writeFileSync(join(root, 'head.css'), '@font-face {font-family: sample;src:url("./font.woff2")} .first {color: blue}');
  writeFileSync(join(root, 'rest.css'), '.second {color: green}');
  writeFileSync(join(root, 'worker.js'), `import { value } from './dep.js'; postMessage(value);`);
  writeFileSync(join(root, 'dep.js'), `export const value = 'worker dependency';`);
  writeFileSync(join(root, 'provider.js'), `export default 'selected provider';`);
  writeFileSync(entry, `import data from 'virtual:config';
console.log(data, import.meta.env.MODE, import.meta.env.BASE_URL, import.meta.env.CUSTOM);`);
  return { current: true, compare: true, root, entry, outdir, mode: 'production', publicDir: 'public',
    defines: { 'import.meta.env.CUSTOM': '"configured"' },
    veinArgs: ['--worker', 'js/test.js=worker.js', '--css', 'head.css', '--css', 'rest.css',
      '--virtual', 'virtual:config=provider.js'] };
}

for (const tool of ['esbuild', 'bun', 'rolldown', 'vite', 'rspack']) {
  test(`${tool}: full worker, ordered CSS, font, provider and browser environment`, async t => {
    const options = app(t);
    const spec = await command({ ...options, tool });
    assert.equal(spec.comparable, true);
    assert.equal(spec.execution, 'api');
    const result = spawnSync(spec.cmd, spec.args, {
      env: { ...process.env, ...spec.env }, cwd: spec.cwd, encoding: 'utf8', timeout: 30000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const read = name => readFileSync(join(options.outdir, name), 'utf8');
    assert.match(read('js/test.js'), /worker dependency/);
    assert.match(read('bundle.css'), /\.first[\s\S]*\.second/);
    assert.ok(read('bundle.css').includes('data:font/woff2') ||
      readdirSync(options.outdir, { recursive: true }).some(file => file.endsWith('.woff2') && read(file) === 'font data'));
    const js = read('bundle.js');
    for (const value of ['selected provider', 'configured', 'production']) assert.ok(js.includes(value), js.slice(-400));
  });
}

test('unsupported inputs cannot become a comparable build', async t => {
  await assert.rejects(command({ ...app(t), tool: 'vite', veinArgs: ['--unknown'] }), { code: 'UNSUPPORTED' });
});

for (const tool of ['vite', 'rspack']) {
  test(`${tool}: serve isolated workers and public files with SPA fallback and isolation headers`, async t => {
    const options = app(t);
    const prepared = { ...options, entry: 'main.js', devArgs: ['--spa', '--isolate'] };
    const server = await startDev({ root: options.root, prepared, tool });
    t.after(() => server.close());
    assert.equal(server.comparable, false);
    assert.match(server.reason, /not watched/);
    const page = await fetch(server.url + 'app', { headers: { Accept: 'text/html' } });
    assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.match(await page.text(), /id="root"/);
    assert.equal(await (await fetch(server.url + 'asset.txt')).text(), 'public asset');
    assert.match(await (await fetch(server.url + 'js/test.js')).text(), /worker dependency/);
  });
}
