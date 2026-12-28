import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

function build(t, source, flags, files = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'vein-fold-'));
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
