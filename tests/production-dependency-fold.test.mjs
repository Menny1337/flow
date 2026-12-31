import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));

function build(t, source, flags, files = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'flow-fold-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'main.js'), source);
  writeFileSync(join(cwd, 'effects.js'), 'globalThis.loaded++; export const unused = 1;');
  writeFileSync(join(cwd, 'live-ok.js'), 'export const live = 2;');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  const result = spawnSync(cli, ['build', 'main.js', ...flags], {
    cwd, env: { PATH: '' }, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { ...result, out: join(cwd, 'dist') };
}

test('production skips dead dynamic imports after defines and keeps live effects', async t => {
  const source = `
    "use strict";
    import { unused } from './effects.js';
    const label = 'outer';
    if (import.meta.env.DEV) {
      var debug = import('./missing-dev.js');
      const label = unused;
    }
    if (process.env.NODE_ENV !== 'production') import('./missing-mode.js');
    __DEBUG__ && import('./missing-flag.js');
    globalThis.load = () => import.meta.env.PROD
      ? import(\`./live-\${globalThis.pick()}.js\`)
      : import('./missing-lazy.js');
    globalThis.result = [debug, label, (function () { return this; })()];
  `;
  for (const flags of [[], ['--sourcemap']]) {
    const result = build(t, source, ['--minify', '--define', '__DEBUG__=false', ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(result.out).filter(f => f.endsWith('.js')).sort(), ['bundle.js', 'chunk-live-ok.js']);
    const bundle = readFileSync(join(result.out, 'bundle.js'), 'utf8');
    assert.doesNotMatch(bundle, /missing-/);
    let calls = 0;
    const ctx = createContext({
      loaded: 0,
      pick() { calls++; return 'ok'; },
      __veinLoadChunk(file) { runInContext(readFileSync(join(result.out, file), 'utf8'), ctx); },
    });
    runInContext(bundle, ctx);
    assert.equal(calls, 0);
    assert.equal((await ctx.load()).live, 2);
    assert.equal(calls, 1);
    assert.equal(ctx.loaded, 1);
    assert.deepEqual(Array.from(ctx.result), [undefined, 'outer', undefined]);
    if (flags.length) {
      const map = JSON.parse(readFileSync(join(result.out, 'bundle.js.map'), 'utf8'));
      assert.ok(map.sourcesContent.includes(source));
      assert.ok(map.mappings.length);
    }
  }
});

test('prefetched wrapper siblings skip only production-dead imports and keep original sources', async t => {
  const source = `require('./a'); require('./b'); require('./c'); require('./d'); require('./lazy');`;
  const lazy = `if (import.meta.env.DEV) import('./missing-dev.js');
    globalThis.load = () => import('./live-ok.js');`;
  const files = { 'a.js': '', 'b.js': '', 'c.js': '', 'd.js': '', 'lazy.js': lazy };
  for (const flags of [[], ['--sourcemap']]) {
    const result = build(t, source, ['--minify', ...flags], files);
    assert.equal(result.status, 0, result.stderr);
    const read = file => readFileSync(join(result.out, file), 'utf8');
    const ctx = createContext({ __veinLoadChunk(file) { runInContext(read(file), ctx); } });
    runInContext(read('bundle.js'), ctx);
    assert.equal((await ctx.load()).live, 2);
    if (flags.length) assert.ok(JSON.parse(read('bundle.js.map')).sourcesContent.includes(lazy));
  }
  assert.match(build(t, source, [], files).stderr, /Cannot resolve '\.\/missing-dev\.js'/);
  files['lazy.js'] = `if (false) import('./dead.js'); import('./missing.js');`;
  assert.match(build(t, source, ['--minify'], files).stderr, /Cannot resolve '\.\/missing\.js'.*lazy\.js/);
});

test('a folded development route does not emit its last lazy chunk', t => {
  const result = build(t, `import { route } from './routes'; globalThis.result = route();`, ['--minify'], {
    'routes.js': `export const route = import.meta.env.DEV
      ? lazy(async () => import('./live-ok.js').then(m => ({ default: m.live })))
      : () => null;`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(result.out).filter(f => f.endsWith('.js')), ['bundle.js']);
  const bundle = readFileSync(join(result.out, 'bundle.js'), 'utf8');
  assert.doesNotMatch(bundle, /live-ok/);
  const ctx = createContext({});
  runInContext(bundle, ctx);
  assert.equal(ctx.result, null);
});

for (const flags of [[], ['--sourcemap']]) test(
  `pruned loaders drop orphan cycles but keep shared and nested lazy targets (${flags.length ? 'mapped' : 'plain'})`, async t => {
  const source = `import { hot } from './routes.js';
    globalThis.hot = hot;
    globalThis.load = () => import('./live.js');`;
  const files = {
    'routes.js': `export const hot = 1;
      export function cold() { return import('./orphan.js'); }
      export function shared() { return import('./shared.js'); }`,
    'orphan.js': `globalThis.orphan = true; export const load = () => import('./nested.js');`,
    'nested.js': `export const back = () => import('./orphan.js');`,
    'live.js': `export const shared = () => import('./shared.js');`,
    'shared.js': `globalThis.starts++; export const value = 42;`,
  };
  const result = build(t, source, ['--minify', ...flags], files);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(result.out).filter(f => f.endsWith('.js')).sort(),
    ['bundle.js', 'chunk-live.js', 'chunk-shared.js']);
  const read = file => readFileSync(join(result.out, file), 'utf8');
  assert.doesNotMatch(read('bundle.js'), /orphan|nested/);
  const ctx = createContext({ starts: 0, __veinLoadChunk(file) { runInContext(read(file), ctx); } });
  runInContext(read('bundle.js'), ctx);
  assert.equal(ctx.hot, 1);
  const live = await ctx.load();
  assert.equal(ctx.starts, 0);
  assert.equal((await live.shared()).value, 42);
  assert.equal((await live.shared()).value, 42);
  assert.equal(ctx.starts, 1);
  assert.equal(ctx.orphan, undefined);
  delete files['orphan.js'];
  assert.match(build(t, source, ['--minify', ...flags], files).stderr, /Cannot resolve '\.\/orphan\.js'.*routes\.js/);
});

test('unused named barrel edges do not pull an inert lazy dependency into startup', async t => {
  const source = `import { hot } from './barrel'; globalThis.hot = hot;
    globalThis.load = () => import('./slow.js');`;
  const files = {
    'package.json': '{"sideEffects":false}',
    'barrel.js': `export { slow } from './slow'; export { hot } from './hot';`,
    'hot.js': `globalThis.events.push('hot'); export const hot = 42;`,
    'slow.js': `const data = 'LAZY_DATA'; const record = { data };
      class View { read() { return record; } }
      export async function slow() { return new View().read(); }`,
  };
  for (const flags of [[], ['--sourcemap']]) {
    const result = build(t, source, ['--minify', ...flags], files);
    assert.equal(result.status, 0, result.stderr);
    const read = file => readFileSync(join(result.out, file), 'utf8');
    assert.doesNotMatch(read('bundle.js'), /LAZY_DATA/);
    let requests = 0;
    const ctx = createContext({ events: [], __veinLoadChunk(file) { requests++; runInContext(read(file), ctx); } });
    runInContext(read('bundle.js'), ctx);
    assert.equal(ctx.hot, 42);
    assert.deepEqual(ctx.events, ['hot']);
    assert.equal(requests, 0);
    const first = await ctx.load();
    assert.equal((await first.slow()).data, 'LAZY_DATA');
    assert.equal(await ctx.load(), first);
    assert.equal(requests, 1);
  }
});

test('a lazy namespace retains eager effects and the original initialization time', async t => {
  const source = `import { hot } from './barrel'; globalThis.hot = hot;
    globalThis.phase = 'late'; globalThis.load = () => import('./state.js');`;
  const files = {
    'package.json': '{"sideEffects":false}',
    'barrel.js': `export { state } from './state'; export const hot = 42;`,
    'state.js': `const read = () => globalThis.phase;
      export const state = /*#__PURE__*/ read();
      export function value() { return state; }
      function unused() { return 'PRIVATE_DEAD'; }`,
  };
  for (const flags of [[], ['--sourcemap']]) {
    const result = build(t, source, ['--minify', ...flags], files);
    assert.equal(result.status, 0, result.stderr);
    const read = file => readFileSync(join(result.out, file), 'utf8');
    const ctx = createContext({ phase: 'early', __veinLoadChunk: file => runInContext(read(file), ctx) });
    assert.doesNotMatch(read('bundle.js'), /PRIVATE_DEAD/);
    runInContext(read('bundle.js'), ctx);
    const ns = await ctx.load();
    assert.deepEqual(Object.keys(ns), ['state', 'value']);
    assert.equal(ns.value(), 'early');
  }
});

test('a surviving loader or observable factory arguments keep lazy lookup keys', async t => {
  for (const load of [`() => import('./live-ok.js')`, `() => arguments[2][globalThis.key]('./live-ok.js')`]) {
    const result = build(t, `import { load } from './routes'; globalThis.load = load;`, ['--minify'], {
      'routes.js': `export function unused() { return import('./live-ok.js'); }
        export const load = ${load};`,
    });
    assert.equal(result.status, 0, result.stderr);
    const read = file => readFileSync(join(result.out, file), 'utf8');
    const ctx = createContext({ key: '__veinImport', __veinLoadChunk(file) { runInContext(read(file), ctx); } });
    runInContext(read('bundle.js'), ctx);
    assert.equal((await ctx.load()).live, 2);
  }
});

test('reachable, unknown, static and development imports still diagnose missing targets', t => {
  for (const [source, flags] of [
    ["if (import.meta.env.DEV) import('./missing.js');", []],
    ["if (import.meta.env.PROD) import('./missing.js');", ['--minify']],
    ["if (flag()) import('./missing.js');", ['--minify']],
    ["if (false, check()) import('./missing.js');", ['--minify']],
    ["if (false) import('./dead.js'); import('./missing.js');", ['--minify']],
    ["import { x } from './missing.js'; if (import.meta.env.DEV) use(x);", ['--minify']],
  ]) {
    const result = build(t, source, flags);
    assert.notEqual(result.status, 0, source);
    assert.match(result.stderr, /Cannot resolve '\.\/missing\.js'/, source);
  }
});
