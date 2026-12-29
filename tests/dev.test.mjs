import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { cli, makeProject } from './project.mjs';

function startDev(t, files, args = [], entry = 'main.ts', base = tmpdir()) {
  return makeProject(t, files, 'flow-native-dev-', base).startDev(entry, args);
}

test('named dev entries serve distinct scripts, maps, chunks, assets and default pages', async t => {
  const dev = await startDev(t, {
    'src/main.ts': `import './main.css'; import icon from './main/icon.svg?byUrl';
      globalThis.icon = icon; globalThis.load = () => import('./main/lazy');`,
    'src/search.ts': `import './search.css'; import icon from './search/icon.svg?byUrl';
      globalThis.icon = icon; globalThis.load = () => import('./search/lazy');`,
    'src/main.css': 'body { color: red }',
    'src/search.css': 'body { color: blue }',
    'src/main/icon.svg': '<svg id="main"/>',
    'src/search/icon.svg': '<svg id="search"/>',
    'src/main/lazy.ts': 'export const value = "main lazy";',
    'src/search/lazy.ts': 'export const value = "search lazy";',
  }, ['--entry', 'main=src/main.ts', '--sourcemap', '--spa'], '--entry=search=src/search.ts');
  assert.equal((await dev.getState()).error, null);
  assert.match(await (await dev.get()).text(), /src="\/main\.js"/);
  assert.match(await (await dev.get('index.html')).text(), /href="\/main\.css"/);
  for (const name of ['main', 'search']) {
    const page = await dev.get(name);
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp(`src="/${name}\\.js"`));
    assert.match(await (await dev.get(`${name}/`)).text(), new RegExp(`src="/${name}\\.js"`));
    assert.match(await (await dev.get(`${name}.html`)).text(), new RegExp(`src="/${name}\\.js"`));
    assert.match(await (await dev.get(`entries/${name}.html`)).text(), new RegExp(`src="/${name}\\.js"`));
    const script = await (await dev.get(`${name}.js`)).text();
    assert.match(script, new RegExp(`sourceMappingURL=${name}\\.js\\.map`));
    assert.match(script, new RegExp(`${name}-0-icon\\.svg`));
    assert.match(script, new RegExp(`chunk-${name}-lazy\\.js`));
    const map = await (await dev.get(`${name}.js.map`)).json();
    assert.ok(map.sources.some(path => path.endsWith(`/src/${name}.ts`)));
    assert.match(await (await dev.get(`${name}.css`)).text(), name === 'main' ? /red/ : /blue/);
    assert.equal((await dev.get(`${name}.css.map`)).status, 200);
    const asset = await dev.get(`assets/${name}-0-icon.svg`);
    assert.equal(await asset.text(), `<svg id="${name}"/>`);
    const chunk = await (await dev.get(`chunk-${name}-lazy.js`)).text();
    assert.match(chunk, new RegExp(`${name} lazy`));
    assert.equal((await dev.get(`chunk-${name}-lazy.js.map`)).status, 200);
  }
  const fallback = await fetch(dev.url + 'search/nested', { headers: { accept: 'text/html' } });
  assert.match(await fallback.text(), /src="\/search\.js"/);
  const unknown = await fetch(dev.url + 'other', { headers: { accept: 'text/html' } });
  assert.match(await unknown.text(), /src="\/main\.js"/);
  assert.equal((await dev.get('bundle.js')).status, 404);
});

test('named dev falls back to its first entry and keeps index distinct from the default page', async t => {
  const dev = await startDev(t, {
    'search.ts': 'globalThis.search = true;',
    'index.ts': 'globalThis.index = true;',
  }, ['--entry', 'index=index.ts'], '--entry=search=search.ts');
  assert.equal((await dev.getState()).error, null);
  assert.match(await (await dev.get()).text(), /src="\/search\.js"/);
  assert.match(await (await dev.get('index.html')).text(), /src="\/search\.js"/);
  assert.match(await (await dev.get('index')).text(), /src="\/index\.js"/);
  assert.match(await (await dev.get('entries/index.html')).text(), /src="\/index\.js"/);
  assert.equal((await dev.get('index.js')).status, 200);
});

test('named dev hot-updates unique modules and reloads shared dependencies across entries', async t => {
  const part = (name, n) => `export const value = '${name}${n}'; import.meta.hot.accept();`;
  const dev = await startDev(t, {
    'src/main.ts': `import { value } from './main-only'; import { shared } from './shared'; globalThis.main = [value, shared];`,
    'src/search.ts': `import { value } from './search-only'; import { shared } from './shared'; globalThis.search = [value, shared];`,
    'src/main-only.ts': part('main', 1),
    'src/search-only.ts': part('search', 1),
    'src/shared.ts': `export const shared = 'shared1'; import.meta.hot.accept();`,
  }, ['--entry', 'search=src/search.ts'], '--entry=main=src/main.ts');
  const first = await dev.getState();
  assert.equal(first.error, null);
  await dev.edit('src/main-only.ts', part('main', 2));
  const hot = await dev.waitForState(s => s.version !== first.version && !s.error, 'unique named HMR');
  assert.equal(hot.entryName, 'main');
  assert.notEqual(hot.hot, null);
  assert.deepEqual(hot.paths, ['/src/main-only.ts']);
  assert.match(await (await dev.get(`__flow/hot.js?v=${hot.version}`)).text(), /main2/);
  assert.match(await (await dev.get('main.js')).text(), /main2/);
  assert.match(await (await dev.get('search.js')).text(), /search1/);
  await dev.edit('src/shared.ts', `export const shared = 'shared2'; import.meta.hot.accept();`);
  const shared = await dev.waitForState(s => s.version !== hot.version && !s.error, 'shared named dependency');
  assert.equal(shared.hot, null);
  assert.equal(shared.entryName, null);
  assert.equal((await dev.get(`__flow/hot.js?v=${hot.version}`)).status, 404);
  assert.match(await (await dev.get('main.js')).text(), /shared2/);
  assert.match(await (await dev.get('search.js')).text(), /shared2/);
});

test('named dev scopes CSS hot swaps and removes only its stale stylesheet', async t => {
  const dev = await startDev(t, {
    'main.ts': `import './main.css'; import './shared.css';`,
    'search.ts': `import './search.css'; import './shared.css';`,
    'main.css': 'body { color: red }',
    'search.css': 'body { color: blue }',
    'shared.css': 'html { padding: 1px }',
  }, ['--entry', 'search=search.ts', '--sourcemap'], '--entry=main=main.ts');
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  await dev.edit('main.css', 'body { color: green }');
  const unique = await dev.waitForState(s => s.version !== initial.version && !s.error, 'unique named CSS');
  assert.equal(unique.cssOnly, true);
  assert.equal(unique.entryName, 'main');
  assert.match(await (await dev.get('main.css')).text(), /green/);
  assert.match(await (await dev.get('search.css')).text(), /blue/);
  await dev.edit('shared.css', 'html { padding: 4px }');
  const shared = await dev.waitForState(s => s.version !== unique.version && !s.error, 'shared named CSS');
  assert.equal(shared.cssOnly, true);
  assert.equal(shared.entryName, null);
  assert.match(await (await dev.get('main.css')).text(), /4px/);
  assert.match(await (await dev.get('search.css')).text(), /4px/);
  await dev.edit('main.ts', 'globalThis.main = true;');
  await dev.waitForState(s => s.version !== shared.version && !s.error, 'removed named CSS');
  assert.equal((await dev.get('main.css')).status, 404);
  assert.equal((await dev.get('main.css.map')).status, 404);
  assert.equal((await dev.get('search.css')).status, 200);
});

test('named dev namespaces generated workers and reports failures on their own pages', async t => {
  const dev = await startDev(t, {
    'main/index.ts': `globalThis.worker = new URL('./job.ts', import.meta.url);`,
    'search/index.ts': `globalThis.worker = new URL('./job.ts', import.meta.url);`,
    'main/job.ts': 'postMessage("main worker");',
    'search/job.ts': 'postMessage("search worker");',
  }, ['--entry', 'search=search/index.ts'], '--entry=main=main/index.ts');
  assert.equal((await dev.getState()).error, null);
  for (const name of ['main', 'search']) {
    const script = await (await dev.get(`${name}.js`)).text();
    const worker = script.match(new RegExp(`worker-${name}-[0-9a-f]+\\.js`))[0];
    assert.match(await (await dev.get(worker)).text(), new RegExp(`${name} worker`));
  }
  const initial = await dev.getState();
  await dev.edit('search/index.ts', `import './missing';`);
  const failed = await dev.waitForState(s => s.version !== initial.version && s.error, 'named page failure');
  assert.match(failed.error, /search:.*missing/);
  assert.equal((await dev.get()).status, 200);
  assert.equal((await dev.get('search')).status, 500);
  await dev.edit('search/index.ts', 'globalThis.search = true;');
  await dev.waitForState(s => s.version !== failed.version && !s.error, 'named page recovery');
  assert.equal((await dev.get('search')).status, 200);
});

test('named dev recovers when a missing shared dependency is created outside the project', async t => {
  const base = await mkdtemp(join(tmpdir(), 'flow-named-external-'));
  const dev = await startDev(t, {
    'src/main.ts': `import { value } from '../../shared'; globalThis.main = value;`,
    'src/search.ts': `import { value } from '../../shared'; globalThis.search = value;`,
  }, ['--entry', 'search=src/search.ts'], '--entry=main=src/main.ts', base);
  t.after(() => rm(base, { recursive: true, force: true }));
  const failed = await dev.getState();
  assert.match(failed.error, /shared/);
  await writeFile(join(base, 'shared.ts'), `export const value = 'external shared';`);
  await dev.waitForState(s => s.version !== failed.version && !s.error, 'external named dependency');
  assert.match(await (await dev.get('main.js')).text(), /external shared/);
  assert.match(await (await dev.get('search.js')).text(), /external shared/);
});

test('dev SPA fallback is opt-in and serves only missing page routes', async t => {
  const files = { 'main.ts': `import './style.css'`, 'style.css': 'body { color: red; }' };
  const plain = await startDev(t, files);
  const navigate = (dev, path) => fetch(dev.url + path, { headers: { accept: 'text/html' } });
  assert.equal((await navigate(plain, 'app')).status, 404);
  const dev = await startDev(t, files, ['--spa']);
  const page = await navigate(dev, 'app/notes?demo=true');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /src="\/bundle\.js"/);
  assert.match(html, /href="\/bundle\.css"/);
  assert.equal((await dev.get('app')).status, 404);
  assert.equal((await navigate(dev, 'missing.js')).status, 404);
  assert.equal((await navigate(dev, '__flow/unknown')).status, 404);
  await writeFile(join(dev.out, 'app'), 'existing file');
  assert.equal(await (await navigate(dev, 'app')).text(), 'existing file');
});

test('dev can isolate the page and its worker across rebuilds', async t => {
  const dev = await startDev(t, { 'main.ts': `new Worker('job.js')`, 'job.js': `postMessage(1)` },
    ['--isolate', '--worker', 'job.js=job.js']);
  const initial = await dev.getState();
  const page = await dev.get();
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'require-corp');
  await dev.edit('job.js', `postMessage(2)`);
  await dev.waitForState(s => s.version !== initial.version && !s.error, 'isolated worker edit');
  assert.equal((await dev.get('job.js')).headers.get('cross-origin-embedder-policy'), 'require-corp');
});

test('dev permits page-only HMR but reloads for a dependency shared with a worker', async t => {
  const dev = await startDev(t, {
    'main.ts': `import './style.css'; import './page'; import './shared'; import url from './job.ts?worker&url'; new Worker(url);`,
    'style.css': 'body { color: red }',
    'page.ts': `globalThis.value = 1; import.meta.hot.accept();`,
    'shared.ts': `export const value = 1; import.meta.hot?.accept();`,
    'job.ts': `import { value } from './shared'; postMessage(value);`,
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  await dev.edit('page.ts', `globalThis.value = 2; import.meta.hot.accept();`);
  const page = await dev.waitForState(s => s.version !== initial.version && !s.error, 'page edit');
  assert.notEqual(page.hot, null);
  await dev.edit('shared.ts', `export const value = 2; import.meta.hot?.accept();`);
  const shared = await dev.waitForState(s => s.version !== page.version && !s.error, 'shared worker edit');
  assert.equal(shared.hot, null);
  const worker = (await (await dev.get('bundle.js')).text()).match(/worker-[0-9a-f]+\.js/)[0];
  assert.match(await (await dev.get(worker)).text(), /value = 2/);
});

test('dev refreshes a script consumed as a CSS URL instead of sending only its factory', async t => {
  const dev = await startDev(t, {
    'main.ts': `import './page.css'; import './part.js';`,
    'page.css': `@import './nested.css';`,
    'nested.css': `body { --source: url('./part.js'); }`,
    'part.js': `globalThis.value = 1; import.meta.hot.accept();`,
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  const after = `globalThis.value = 2; import.meta.hot.accept();`;
  await dev.edit('part.js', after);
  const next = await dev.waitForState(s => s.version !== initial.version, 'script and URL edit');
  assert.equal(next.error, null);
  assert.equal(next.hot, null);
  const css = await (await dev.get('bundle.css')).text();
  assert.equal(await (await dev.get(css.match(/url\("([^"]+)"\)/)[1])).text(), after);
});

test('dev reloads when an edited script also supplies an imported string', async t => {
  const dev = await startDev(t, {
    'main.ts': `import './part.js'; import text from './part.js?byContent'; globalThis.source = text;`,
    'part.js': `globalThis.value = 1;`,
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  const after = `globalThis.value = 2;`;
  await dev.edit('part.js', after);
  const next = await dev.waitForState(s => s.version !== initial.version, 'script and text edit');
  assert.equal(next.error, null);
  assert.equal(next.hot, null);
  const context = {};
  runInNewContext(await (await dev.get('bundle.js')).text(), context);
  assert.equal(context.source, after);
});

test('dev serves and rebuilds sibling worker and stylesheet entries', async t => {
  const dev = await startDev(t, {
    'page/main.ts': `new Worker('js/job.js');`,
    'worker/index.js': `import { label } from './part'; self.postMessage(label);`,
    'worker/part.js': `export const label = 'before';`,
    'theme.css': `@font-face { src: url(font.woff2) }`,
    'font.woff2': Buffer.from([0, 255, 2]),
  }, ['--worker', 'js/job.js=worker/index.js', '--css', 'theme.css'], 'page/main.ts');
  const initial = await dev.getState();
  assert.ok(!initial.error, JSON.stringify(initial));
  assert.match(await (await dev.get()).text(), /bundle\.css/);
  const worker = await dev.get('js/job.js');
  assert.match(worker.headers.get('content-type'), /javascript/);
  assert.match(await worker.text(), /before/);
  const css = await (await dev.get('bundle.css')).text();
  const font = await dev.get(css.match(/url\("(.+?)"\)/)[1]);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.deepEqual(await font.bytes(), Uint8Array.of(0, 255, 2));

  await dev.edit('worker/part.js', `export const label = 'after';`);
  const updated = await dev.waitForState(s => s.version !== initial.version && !s.error, 'worker edit');
  assert.match(await (await dev.get('js/job.js')).text(), /after/);
  await dev.edit('theme.css', 'body { color: red }');
  await dev.waitForState(s => s.version !== updated.version && s.cssOnly, 'stylesheet edit');
  assert.match(await (await dev.get('bundle.css')).text(), /red/);
});

test('dev reloads inline package CSS dependencies but keeps ordinary CSS edits style-only', async t => {
  const dev = await startDev(t, {
    'app/main.js': `import css from '@example/ui/theme.css?inline';
      import './page.css'; globalThis.theme = css;`,
    'app/page.css': 'body { padding: 1px }',
    'node_modules/@example/ui/package.json': JSON.stringify({ exports: { './theme.css': './src/light.css' } }),
    'node_modules/@example/ui/src/light.css': '@import "./palette.css"; .light { color: var(--ink) }',
    'node_modules/@example/ui/src/palette.css': ':root { --ink: black }',
  }, [], 'app/main.js');
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  async function theme() {
    const context = {};
    runInNewContext(await (await dev.get('bundle.js')).text(), context);
    return context.theme;
  }
  assert.match(await theme(), /--ink: black/);
  await dev.edit('app/page.css', 'body { padding: 4px }');
  const page = await dev.waitForState(s => s.version !== initial.version, 'ordinary CSS');
  assert.equal(page.cssOnly, true);
  assert.equal((await (await dev.get('bundle.css')).text()).trim(), 'body { padding: 4px }');
  await dev.edit('node_modules/@example/ui/src/palette.css', ':root { --ink: blue }');
  const edited = await dev.waitForState(s => s.version !== page.version, 'inline CSS import');
  assert.equal(edited.error, null);
  assert.equal(edited.cssOnly, false);
  assert.match(await theme(), /--ink: blue/);
});

test('dev serves file URLs and refreshes their original bytes', async t => {
  const dev = await startDev(t, {
    'main.ts': `globalThis.font = new URL('type.ttf', import.meta.url).href;`,
    'type.ttf': Buffer.from([0, 255, 1]),
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  const context = { URL, location: { href: dev.url } };
  runInNewContext(await (await dev.get('bundle.js')).text(), context);
  const font = await fetch(context.font);
  assert.equal(font.headers.get('content-type'), 'font/ttf');
  assert.deepEqual(await font.bytes(), Uint8Array.of(0, 255, 1));
  await dev.edit('type.ttf', Buffer.from([1, 2, 3, 4]));
  await dev.waitForState(s => s.version !== initial.version && !s.error, 'font edit');
  assert.deepEqual(await (await fetch(context.font)).bytes(), Uint8Array.of(1, 2, 3, 4));
});

test('dev refreshes a JSON resource URL and its parsed import together', async t => {
  const dev = await startDev(t, {
    'main.ts': `import url from './news.json?url';
      import data from './news.json';
      globalThis.news = { url, count: data.entries.length };`,
    'news.json': '{"entries":[1]}',
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  async function check(entries) {
    const context = { URL, location: { href: dev.url } };
    runInNewContext(await (await dev.get('bundle.js')).text(), context);
    assert.equal(context.news.count, entries.length);
    assert.deepEqual(await (await fetch(context.news.url)).json(), { entries });
  }
  await check([1]);
  await dev.edit('news.json', '{"entries":[2,3]}');
  await dev.waitForState(s => s.version !== initial.version && !s.error, 'news edit');
  await check([2, 3]);
});

test('dev updates both resource and text imports when their common file changes', async t => {
  const before = '<svg id="before"/>';
  const after = '<svg id="after"/>';
  const dev = await startDev(t, {
    'main.ts': `import url from './icon.svg?byUrl';
      import source from './icon.svg?byContent';
      globalThis.icon = { url, source };`,
    'icon.svg': before,
  });
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  async function check(expected) {
    const context = {};
    runInNewContext(await (await dev.get('bundle.js')).text(), context);
    assert.equal(context.icon.source, expected);
    const resource = await dev.get(context.icon.url);
    assert.equal(resource.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await resource.text(), expected);
  }
  await check(before);
  await dev.edit('icon.svg', after);
  await dev.waitForState(s => s.version !== initial.version && !s.error, 'SVG edit');
  await check(after);
});

test('native flow dev serves, detects dependency edits, bumps version and shuts down cleanly', { timeout: 25_000 }, async t => {
  const dev = await startDev(t, {
    'main.ts': `import { label } from './part';\nglobalThis.result = label;`,
    'part.ts': `export const label = 'dev_v1';`,
  });

  const initial = await dev.getState();
  assert.ok(!initial.error, JSON.stringify(initial));

  const index = await dev.get();
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('cross-origin-embedder-policy'), null);
  assert.match(index.headers.get('content-type') || '', /^text\/html/i);
  const html = await index.text();
  assert.match(html, /id="root"/);
  assert.match(html, /<script\b/i);
  assert.match(html, /\/__flow/);

  const js1 = await dev.get('bundle.js');
  assert.equal(js1.status, 200);
  assert.match(js1.headers.get('content-type') || '', /javascript/i);
  assert.match(await js1.text(), /dev_v1/);

  await dev.edit('part.ts', `export const label = 'dev_v2';`);
  const next = await dev.waitForState(
    state => state.version !== initial.version && !state.error,
    'version bump after dependency edit',
  );
  assert.notEqual(next.version, initial.version);
  assert.equal(next.previous, initial.version);
  assert.equal(next.hot, 1);
  assert.deepEqual(next.paths, ['/part.ts']);
  const patch = `__flow/hot.js?v=${next.version}`;
  const factory = await dev.get(patch);
  assert.equal(factory.status, 200);
  assert.match(await factory.text(), /dev_v2/);

  const js2 = await dev.get('bundle.js');
  assert.equal(js2.status, 200);
  assert.match(await js2.text(), /dev_v2/);

  await dev.edit('main.ts', `globalThis.result = 'removed import';`);
  const changed = await dev.waitForState(s => s.version !== next.version, 'graph change');
  assert.equal(changed.hot, null);
  assert.equal((await dev.get(patch)).status, 404);
});

const packageFiles = {
  'node_modules/probe/package.json': '{"name":"probe","main":"index.js"}',
  'node_modules/probe/index.js': `
    export const readHot = (require) => import /* gap */ .meta.hot;
    globalThis.packageHot = readHot(null)
    import /* gap */ .meta.hot?.data;`,
};

test('build disables guarded import.meta.hot in packages, entry and lazy scripts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-hot-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'node_modules/probe'), { recursive: true });
  for (const [name, source] of Object.entries(packageFiles)) await writeFile(join(dir, name), source);
  const code = `if (import\u00a0.meta.hot) import\u00a0.meta.hot.accept();
    globalThis.enabled = !!import\u00a0.meta.hot;`;
  await writeFile(join(dir, 'lazy.ts'), code);
  for (const split of [false, true]) {
    await writeFile(join(dir, 'main.ts'), `import 'probe';` + code + (split ? `globalThis.lazy = () => import('./lazy');` : ''));
    for (const flags of [[], ['--minify']]) {
      const result = spawnSync(cli, ['build', 'main.ts', ...flags], { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const ctx = {};
      const run = async file => {
        const js = await readFile(join(dir, 'dist', file), 'utf8');
        assert.doesNotMatch(js, /import\.meta\.hot|__veinHot|__veinUpdate|__flow\/hot/);
        runInNewContext(js, ctx);
      };
      ctx.__veinLoadChunk = run;
      await run('bundle.js');
      assert.equal(ctx.enabled, false);
      assert.ok(Object.hasOwn(ctx, 'packageHot'));
      assert.equal(ctx.packageHot, undefined);
      if (split) {
        delete ctx.enabled;
        await ctx.lazy();
        assert.equal(ctx.enabled, false);
      }
    }
  }
});

// Set FLOW_PLAYWRIGHT to the Playwright module path to exercise installed Chrome.
test('Chrome preserves live imports, hot data and lazy state, and reloads unsafe edits', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 45_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const part = n => `
    export const value: number = ${n};
    const hot = import.meta.hot;
    if (hot) {
      globalThis.saved = hot.data.count || 0;
      hot.dispose(data => { data.count = globalThis.saved + 1; });
      hot.accept(next => globalThis.log.push([value, next.value]));
      globalThis.invalidate = () => hot.invalidate();
    }`;
  const lazy = n => `
    export const value = ${n};
    if (import.meta.hot) import.meta.hot.accept();`;
  const dev = await startDev(t, {
    ...packageFiles,
    'main.ts': `
      import 'probe';
      import { value } from './part';
      import { name } from './dep';
      import './app.css';
      import './plain';
      globalThis.cjsKeys = Object.keys(require('./interop.js'));
      globalThis.log = [];
      globalThis.read = () => [value, name];
      globalThis.lazy = () => import('./lazy');
      if (import.meta.hot) import.meta.hot.accept('./dep', next => globalThis.accepted = next.name);`,
    'part.ts': part(1),
    'lazy.js': lazy(10),
    'dep.js': `export const name = 'first';`,
    'plain.js': `globalThis.plain = 1;`,
    'interop.js': `exports.__esModule = true; Object.defineProperty(exports, 'name', {enumerable: true, get: () => 'ok'});`,
    'app.css': 'body { color: red; }',
  });
  await page.goto(dev.url);
  assert.deepEqual(await page.evaluate(() => window.cjsKeys), ['__esModule', 'name']);
  assert.equal(await page.evaluate(() => typeof window.packageHot?.accept), 'function');
  await page.evaluate(async () => {
    window.marker = 'kept';
    window.loaded = await window.lazy();
  });
  for (const n of [2, 3]) {
    await dev.edit('part.ts', part(n));
    await page.waitForFunction(n => window.read?.()[0] === n, n);
    assert.equal(await page.evaluate(() => window.saved), n - 1);
  }
  assert.deepEqual(await page.evaluate(() => window.log), [[1, 2], [2, 3]]);
  await dev.edit('dep.js', `export const name = 'second';`);
  await page.waitForFunction(() => window.accepted === 'second');
  assert.deepEqual(await page.evaluate(() => window.read()), [3, 'second']);
  await dev.edit('app.css', 'body { color: blue; }');
  await page.waitForFunction(() => getComputedStyle(document.body).color === 'rgb(0, 0, 255)');
  await dev.edit('lazy.js', lazy(11));
  await page.waitForFunction(() => window.loaded?.value === 11);
  assert.ok(await page.evaluate(async () => window.loaded === await window.lazy()));
  assert.equal(await page.evaluate(() => window.marker), 'kept');
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => window.invalidate())]);
  assert.equal(await page.evaluate(() => window.marker), undefined);
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('plain.js', `globalThis.plain = 2;`);
  await page.waitForFunction(() => window.plain === 2);
  assert.equal(await page.evaluate(() => window.marker), undefined);
  await dev.edit('part.ts', `import './missing';`);
  await page.getByText(/Flow build failed/).waitFor();
  await dev.edit('part.ts', part(4));
  await page.waitForFunction(() => window.read?.()[0] === 4);
  assert.equal(await page.locator('pre').count(), 0);
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('part.ts', part(5) + '\nexport const added = 1;');
  await page.waitForFunction(() => window.read?.()[0] === 5 && !window.marker);
  assert.deepEqual(errors, []);
});

test('Chrome dispatches hot events to current module listeners with changed source paths', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const part = n => `
    const hot = import.meta.hot;
    hot.on('vite:beforeUpdate', () => window.order.push('before ${n}'));
    hot.dispose(() => window.order.push('dispose ${n}'));
    hot.accept(() => window.order.push('accept ${n}'));
    hot.on('vite:afterUpdate', () => window.order.push('after ${n}'));`;
  const dev = await startDev(t, {
    'main.ts': `
      import './nested/part';
      import './app.css';
      window.order = [];
      window.updated = [];
      window.events = [];
      const removed = () => window.order.push('removed');
      import.meta.hot.on('vite:afterUpdate', removed);
      import.meta.hot.off('vite:afterUpdate', removed);
      import.meta.hot.on('vite:beforeUpdate', payload => window.events.push(payload));
      import.meta.hot?.on('vite:afterUpdate', payload => {
        for (const update of payload.updates) {
          if (update.type === 'js-update') window.updated.push(update.path);
          else window.color = getComputedStyle(document.body).color;
        }
        window.events.push(payload);
      });
      import.meta.hot.on('vite:error', payload => window.failure = payload.err.message);
      import.meta.hot.on('vite:beforeFullReload', payload => sessionStorage.reload = payload.type);`,
    'nested/part.js': part(1),
    'app.css': 'body { color: red; }',
  });
  await page.goto(dev.url);
  await dev.edit('nested/part.js', part(2));
  await page.waitForFunction(() => window.events.length === 2);
  assert.deepEqual(await page.evaluate(() => window.order), ['before 1', 'dispose 1', 'accept 1', 'after 2']);
  await dev.edit('app.css', 'body { color: blue; }');
  await page.waitForFunction(() => window.events.length === 4);
  assert.equal(await page.evaluate(() => window.color), 'rgb(0, 0, 255)');
  assert.deepEqual(await page.evaluate(() => window.updated), ['/nested/part.js']);
  const events = await page.evaluate(() => window.events);
  for (const [index, type, path] of [[0, 'js-update', '/nested/part.js'], [2, 'css-update', '/app.css']]) {
    const timestamp = events[index].updates[0].timestamp;
    assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0);
    assert.deepEqual(events[index], { type: 'update', updates: [{ type, path, acceptedPath: path, timestamp }] });
    assert.deepEqual(events[index + 1], events[index]);
  }
  await dev.edit('nested/part.js', `import './missing.js';`);
  await page.waitForFunction(() => window.failure?.includes('missing.js'));
  assert.equal(await page.evaluate(() => window.events.length), 4);
  await dev.edit('nested/part.js', part(3));
  await page.waitForFunction(() => sessionStorage.reload === 'full-reload' && !document.querySelector('pre'));
  assert.deepEqual(errors, []);
});

test('Chrome refreshes a mounted React component and reloads on a hook change', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      inject() { return 42; },
      onCommitFiberRoot(id) { window.renderer = id; },
    };
  });
  const counter = (label, setup = '') => `
    import { useState } from 'react';
    export default function Counter() {
      const [count, setCount] = useState(0);
      ${setup}
      return <button onClick={() => setCount(count + 1)}>${label}: {count}</button>;
    }`;
  // Resolve the pinned React packages from the repository.
  const base = fileURLToPath(new URL('../.flow', import.meta.url));
  await mkdir(base, { recursive: true });
  const dev = await startDev(t, {
    'main.ts': `
      import { createRoot } from 'react-dom/client';
      import { createElement } from 'react';
      import Counter from './counter';
      import { Label } from './label';
      import './observer';
      document.title = Label().props.children;
      createRoot(document.getElementById('root')).render(createElement(Counter));`,
    'observer.js': `
      import './counter';
      import.meta.hot.accept('./counter', next => window.accepted = next.default.name);`,
    'counter.tsx': counter('Before'),
    'label.jsx': `export function Label() { return <span>First</span>; }`,
  }, [], 'main.ts', base);
  await page.goto(dev.url);
  await page.getByRole('button', { name: 'Before: 0' }).click();
  await page.getByText('Before: 1').waitFor();
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('counter.tsx', counter('After'));
  await page.getByText('After: 1').click();
  await page.getByText('After: 2').waitFor();
  assert.deepEqual(await page.evaluate(() => [window.marker, window.renderer, window.accepted]),
    [true, 42, 'Counter']);
  await dev.edit('counter.tsx', counter('Reset', 'const [other] = useState(1);'));
  await page.getByText('Reset: 0').waitFor();
  assert.equal(await page.evaluate(() => window.marker), undefined);
  // A JSX function called directly has no mounted component to refresh.
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('label.jsx', `export function Label() { return <span>Second</span>; }`);
  await page.waitForFunction(() => document.title === 'Second');
  assert.equal(await page.evaluate(() => window.marker), undefined);
  assert.deepEqual(errors, []);
});

test('Chrome refreshes memo and separate default exports without recreating private component types', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const counter = (text, style = 'red') => `
    import { useState } from 'react';
    import { styled } from './styled';
    const Button = styled.button\`color: ${style}\`;
    const Counter = () => {
      const [n, set] = useState(0);
      const label = n ? \`${text}: \${n}\` : 'Start';
      return <Button onClick={() => set(n + 1)}>{label}</Button>;
    };
    Counter.propTypes = {};
    export default Counter;`;
  const panel = (heading, initial = 0) => `
    import React from 'react';
    export const Panel = React.memo((props) => {
      const [n, set] = React.useState(${initial});
      let content;
      if (props.hidden) content = null;
      else content = <><b>${heading}</b>: {n}</>;
      return <button title={\`mode: \${import.meta.env.MODE}\`} onClick={() => set(n + 1)}>{content}</button>;
    });`;
  const base = fileURLToPath(new URL('../.flow', import.meta.url));
  await mkdir(base, { recursive: true });
  const dev = await startDev(t, {
    'main.jsx': `
      import { createRoot } from 'react-dom/client';
      import Counter from './counter';
      import { Panel } from './panel';
      const root = createRoot(document.getElementById('root'));
      window.renderApp = () => root.render(<><Counter/><Panel/></>);
      window.renderApp();`,
    'styled.jsx': `export const styled = { button() {
      window.styles = (window.styles || 0) + 1;
      return props => <button {...props}/>;
    } };`,
    'counter.jsx': counter('Count'),
    'panel.tsx': panel('Panel'),
  }, [], 'main.jsx', base);
  await page.goto(dev.url);
  await page.getByText('Start').click();
  await page.getByText('Panel').click();
  await page.getByText('Count: 1').waitFor();
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('counter.jsx', counter('Clicks'));
  await page.getByText('Clicks: 1').waitFor();
  assert.equal(await page.evaluate(() => window.styles), 1);
  await dev.edit('panel.tsx', panel('Updated'));
  await page.getByText('Updated: 1').waitFor();
  await page.evaluate(() => window.renderApp());
  await page.getByText('Updated: 1').click();
  await page.getByText('Updated: 2').waitFor();
  assert.equal(await page.evaluate(() => window.marker), true);
  await dev.edit('panel.tsx', panel('Reset', 3));
  await page.getByText('Reset: 3').waitFor();
  assert.equal(await page.evaluate(() => window.marker), undefined);
  assert.deepEqual(errors, []);
});

test('Chrome polling replaces a self-accepted entry and recovers after a failed callback', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => { delete window.EventSource; });
  const entry = n => `
    globalThis.value = ${n};
    if (import.meta.hot) {
      import.meta.hot.dispose(async data => { data.previous = ${n}; });
      globalThis.previous = import.meta.hot.data.previous;
      import.meta.hot.accept(() => {
        if (${n} === 2) throw new Error('application rejected update');
      });
    }`;
  const dev = await startDev(t, { 'main.ts': entry(1) });
  await page.goto(dev.url);
  await page.evaluate(() => { window.marker = true; });
  await dev.edit('main.ts', entry(2));
  await page.waitForFunction(() => window.value === 2 && window.previous === 1);
  assert.equal(await page.evaluate(() => window.marker), true);
  await dev.edit('main.ts', entry(3));
  await page.waitForFunction(() => window.value === 3 && !window.marker);
  await dev.edit('main.ts', entry(4));
  await page.waitForFunction(() => window.value === 4 && window.previous === 3);
});

test('native flow dev serves 500 reload page on initial failure and recovers on edit', { timeout: 25_000 }, async t => {
  const dev = await startDev(t, {
    'main.ts': `import './missing.js';`,
  });

  const initial = await dev.getState();
  assert.ok(initial.error, JSON.stringify(initial));
  assert.match(String(initial.error), /missing\.js/);

  const brokenPage = await dev.get();
  assert.equal(brokenPage.status, 500);
  assert.match(brokenPage.headers.get('content-type') || '', /^text\/html/i);
  const brokenHtml = await brokenPage.text();
  assert.match(brokenHtml, /<script\b/i);
  assert.match(brokenHtml, /\/__flow/);
  assert.match(brokenHtml, /reload/i);

  await dev.edit('main.ts', `globalThis.ok = 'recovered_v2';`);
  const recovered = await dev.waitForState(
    state => state.version !== initial.version && !state.error,
    'recovery and version bump after fixing entry',
  );
  assert.notEqual(recovered.version, initial.version);

  const okPage = await dev.get();
  assert.equal(okPage.status, 200);
  assert.match(okPage.headers.get('content-type') || '', /^text\/html/i);
  const okHtml = await okPage.text();
  assert.match(okHtml, /<script\b/i);
  assert.match(okHtml, /\/__flow/);

  const js = await dev.get('bundle.js');
  assert.equal(js.status, 200);
  assert.match(await js.text(), /recovered_v2/);
});
