import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { command } from './index.mjs';
import { startDev } from './dev.mjs';

test('current Flow receives explicit aliases without changing historical commands', async () => {
  const root = import.meta.dirname;
  const options = { root, entry: join(root, 'main.js'), mode: 'production', outdir: join(root, 'dist'),
    aliases: { '@': 'web/src', path: 'node_modules/path-browserify' }, flowArgs: ['--condition', 'source'] };
  const spec = await command({ ...options, current: true, tool: 'flow', flow: '/flow' });
  assert.deepEqual(spec.args.slice(-6), ['--alias', `@=${root}/web/src`,
    '--alias', `path=${root}/node_modules/path-browserify`, ...options.flowArgs]);
  assert.equal(spec.execution, 'native');
  assert.equal(spec.comparable, true);
  assert.ok(!spec.adaptations.some(note => note.includes('no alias flag')));
  const historical = await command({ ...options, tool: 'vein06', vein06: '/vein06' });
  assert.ok(!historical.args.includes('--alias') && !historical.args.includes('--condition'));
  assert.ok(historical.adaptations.some(note => note.includes('no alias flag')));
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
    flowArgs: ['--worker', 'js/test.js=worker.js', '--css', 'head.css', '--css', 'rest.css',
      '--virtual', 'virtual:config=provider.js'] };
}

function build(options, spec) {
  const result = spawnSync(spec.cmd, spec.args, {
    env: { ...process.env, ...spec.env }, cwd: spec.cwd, encoding: 'utf8', timeout: 30000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return name => readFileSync(join(options.outdir, name), 'utf8');
}

for (const tool of ['esbuild', 'bun', 'rolldown', 'vite', 'rspack']) {
  test(`${tool}: full worker, ordered CSS, font, provider and browser environment`, async t => {
    const options = app(t);
    const spec = await command({ ...options, tool });
    assert.equal(spec.comparable, true);
    assert.equal(spec.execution, 'api');
    const read = build(options, spec);
    assert.match(read('js/test.js'), /worker dependency/);
    assert.match(read('bundle.css'), /\.first[\s\S]*\.second/);
    assert.ok(read('bundle.css').includes('data:font/woff2') ||
      readdirSync(options.outdir, { recursive: true }).some(file => file.endsWith('.woff2') && read(file) === 'font data'));
    const js = read('bundle.js');
    for (const value of ['selected provider', 'configured', 'production']) assert.ok(js.includes(value), js.slice(-400));
  });

  test(`${tool}: serve SVG and JSON URLs separately from SVG and CSS text`, async t => {
    const options = { ...app(t), tool, project: { id: 'p5' }, flowArgs: [] };
    const svg = '<svg id="editor-icon"/>';
    writeFileSync(join(options.root, 'icon.svg'), svg);
    writeFileSync(join(options.root, 'news.json'), '{"title":"item"}');
    writeFileSync(options.entry, `import url from './icon.svg?byUrl';
import text from './icon.svg?byContent';
import css from './rest.css?inline';
import news from './news.json?url';
console.log(JSON.stringify([url, text, css, news]));`);
    const read = build(options, await command(options));
    const result = spawnSync(process.execPath, [join(options.outdir, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const [url, text, css, news] = JSON.parse(result.stdout);
    const asset = url => read(new URL(url, 'http://localhost/').pathname);
    assert.equal(asset(url), svg);
    assert.equal(text, svg);
    assert.match(css, /\.second/);
    assert.deepEqual(JSON.parse(asset(news)), { title: 'item' });
  });
}

test('Rolldown keeps the legacy tooltip media query and resolves p5 images from the Sass entry', async t => {
  const options = { ...app(t), tool: 'rolldown', project: { id: 'p5' }, flowArgs: [] };
  mkdirSync(join(options.root, 'styles/partials'), { recursive: true });
  mkdirSync(join(options.root, 'node_modules/tips'), { recursive: true });
  writeFileSync(join(options.root, 'node_modules/tips/main.css'), '@media screen and (min-width: 0\\0 ) { .tooltip { width: 250px } }');
  writeFileSync(join(options.root, 'styles/main.scss'), "@import '~tips/main'; @import 'partials/icon';");
  writeFileSync(join(options.root, 'styles/partials/_icon.scss'), '.icon { background: url("../icon.svg?byUrl") }');
  writeFileSync(join(options.root, 'icon.svg'), '<svg/>');
  writeFileSync(options.entry, `require('./styles/main.scss');`);
  const read = build(options, await command(options));
  const css = read('bundle.css');
  assert.match(css, /0\\0.*\.tooltip/);
  const [, path] = css.match(/url\("(.+\.svg)\?byUrl"\)/);
  assert.equal(read(path), '<svg/>');
});

test('unsupported inputs cannot become a comparable build', async t => {
  await assert.rejects(command({ ...app(t), tool: 'vite', flowArgs: ['--unknown'] }), { code: 'UNSUPPORTED' });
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
