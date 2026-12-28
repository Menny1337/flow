import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

function makeApp(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'vein-stmt-shake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, source) => writeFileSync(join(dir, name), source);
  for (const [name, source] of Object.entries(files)) write(name, source);
  const out = join(dir, 'dist');
  const build = (...args) => spawnSync(cli, ['build', join(dir, 'main.js'), '--outdir', out, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: '' },
    timeout: 15_000,
  });
  const read = (name = 'bundle.js') => readFileSync(join(out, name), 'utf8');
  return { dir, out, write, build, read };
}

test('removes unused pure const/let/var, function, and class declarations', t => {
  const { build, read } = makeApp(t, {
    'main.js': `import { live } from './lib'; require('./shim'); globalThis.result = live();`,
    'shim.js': `module.exports = {};`,
    'lib.js': `
      const deadStr = 'DEAD_CONST_STR';
      let deadArr = [1, 2, 'DEAD_LET_ARR'];
      var deadObj = { a: 'DEAD_VAR_OBJ', fn() { return 1; } };
      const deadArrow = (x) => 'DEAD_ARROW_' + x;
      const deadFnExpr = function () { return 'DEAD_FN_EXPR'; };
      const deadLogic = (deadStr || deadArr) && 'DEAD_LOGIC';
      const deadTern = deadLogic ? 'DEAD_TERN_A' : 'DEAD_TERN_B';
      const deadClassExpr = class {
        method() { return 'DEAD_CLASS_EXPR'; }
      };
      class DeadClass {
        value = 'DEAD_CLASS_FIELD';
        static helper() { return 'DEAD_CLASS_STATIC_METHOD'; }
        get label() { return 'DEAD_CLASS_DECL'; }
      }
      function deadFn() { return 'DEAD_FN_DECL'; }
      export function live() { return 42; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const script = read();
  for (const sentinel of [
    'DEAD_CONST_STR',
    'DEAD_LET_ARR',
    'DEAD_VAR_OBJ',
    'DEAD_ARROW_',
    'DEAD_FN_EXPR',
    'DEAD_LOGIC',
    'DEAD_TERN_A',
    'DEAD_TERN_B',
    'DEAD_CLASS_EXPR',
    'DEAD_CLASS_FIELD',
    'DEAD_CLASS_STATIC_METHOD',
    'DEAD_CLASS_DECL',
    'DEAD_FN_DECL',
  ]) {
    assert.ok(!script.includes(sentinel), `Expected ${sentinel} to be pruned`);
  }
  const ctx = {};
  runInNewContext(script, ctx);
  assert.equal(ctx.result, 42);
});

test('prunes dead declarators from comma-joined statements while keeping live and impure siblings', t => {
  const { build, read } = makeApp(t, {
    'main.js': `import { run } from './lib'; require('./shim'); globalThis.result = run();`,
    'shim.js': `module.exports = {};`,
    'lib.js': `
      var firstDead = 'FIRST_DEAD', liveMid = 'LIVE_MID', lastDead = () => 'LAST_DEAD';
      var sideA = (globalThis.log.push('A'), 1), midDead = 'MID_DEAD', sideB = (globalThis.log.push('B'), 2);
      var leadDead = 'LEAD_DEAD', leadDead2 = () => 'LEAD_DEAD2', sideC = (globalThis.log.push('C'), 3);
      var sideD = (globalThis.log.push('D'), 4), tailDead = 'TAIL_DEAD', tailDead2 = () => 'TAIL_DEAD2';
      var allDead1 = 'ALL_DEAD_1', allDead2 = () => 'ALL_DEAD_2';
      export function run() { return [liveMid, sideA, sideB, sideC, sideD]; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const script = read();
  for (const sentinel of [
    'FIRST_DEAD', 'LAST_DEAD', 'MID_DEAD',
    'LEAD_DEAD', 'LEAD_DEAD2', 'TAIL_DEAD', 'TAIL_DEAD2',
    'ALL_DEAD_1', 'ALL_DEAD_2',
  ]) {
    assert.ok(!script.includes(sentinel), `Expected ${sentinel} to be pruned`);
  }
  const ctx = { log: [] };
  runInNewContext(script, ctx);
  assert.deepEqual(Array.from(ctx.log), ['A', 'B', 'C', 'D']);
  assert.deepEqual(Array.from(ctx.result), ['LIVE_MID', 1, 2, 3, 4]);
});

test('eliminates transitive dead chains within and across ESM modules', t => {
  const { build, read } = makeApp(t, {
    'main.js': `import { used } from './mid'; globalThis.result = used();`,
    'mid.js': `
      import { liveHelper, coldHelper } from './leaf';
      var coldFn = () => coldHelper();
      var coldWrapper = () => coldFn();
      const coldRef = coldWrapper;
      export function used() { return liveHelper(); }
    `,
    'leaf.js': `
      function deepCold() { return 'CROSS_MOD_DEAD_CHAIN'; }
      var coldTable = { msg: 'CROSS_MOD_COLD_TABLE' };
      export function coldHelper() { return coldTable.msg + deepCold(); }
      export function liveHelper() { return 'LIVE_OK'; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const script = read();
  assert.ok(!script.includes('CROSS_MOD_DEAD_CHAIN'));
  assert.ok(!script.includes('CROSS_MOD_COLD_TABLE'));
  assert.ok(!script.includes('coldHelper'));
  const ctx = {};
  runInNewContext(script, ctx);
  assert.equal(ctx.result, 'LIVE_OK');
});

test('handles /*#__PURE__*/, /*@__PURE__*/, and /* #__PURE__ */ calls while preserving arg and callee effects', t => {
  const { build, read } = makeApp(t, {
    'main.js': `import { get } from './lib'; require('./shim'); globalThis.result = get();`,
    'shim.js': `module.exports = {};`,
    'lib.js': `
      function make(tag) { globalThis.log.push('make:' + tag); return tag; }
      function arg(tag) { globalThis.log.push('arg:' + tag); return tag; }
      function keep(tag) { return tag; }
      class Box { constructor(v) { globalThis.log.push('box:' + v); this.v = v; } }
      const dead1 = /*#__PURE__*/ make('DEAD_HASH');
      const dead2 = /*@__PURE__*/ make('DEAD_AT');
      const dead3 = /* #__PURE__ */ make('DEAD_SPACED');
      const deadNew = /* @__PURE__ */ new Box('DEAD_NEW');
      const deadSet = /* @__PURE__ */ new Set(['DEAD_SET']);
      const deadNested = /*#__PURE__*/ make(/*#__PURE__*/ make('DEAD_NESTED'));
      /*#__PURE__*/ make('DEAD_STANDALONE');
      const keepArg = /*#__PURE__*/ make(arg('KEEP_ARG'));
      const keepNestedUnannotated = /*#__PURE__*/ make(make('KEEP_INNER'));
      const keepSpread = /*#__PURE__*/ make(...(globalThis.log.push('spread'), ['KEEP_SPREAD']));
      const keepCallee = /*#__PURE__*/ (globalThis.log.push('callee'), make)('KEEP_CALLEE');
      const keepChain = /*#__PURE__*/ make('KEEP_CHAIN').length;
      const livePure = /*#__PURE__*/ keep('LIVE_PURE');
      export function get() { return livePure; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const script = read();
  for (const sentinel of [
    'DEAD_HASH', 'DEAD_AT', 'DEAD_SPACED', 'DEAD_NEW', 'DEAD_SET', 'DEAD_NESTED', 'DEAD_STANDALONE',
  ]) {
    assert.ok(!script.includes(sentinel), `Expected ${sentinel} to be pruned`);
  }
  const ctx = { log: [] };
  runInNewContext(script, ctx);
  assert.equal(ctx.result, 'LIVE_PURE');
  assert.deepEqual(Array.from(ctx.log), [
    'arg:KEEP_ARG', 'make:KEEP_ARG',
    'make:KEEP_INNER', 'make:KEEP_INNER',
    'spread', 'make:KEEP_SPREAD',
    'callee', 'make:KEEP_CALLEE',
    'make:KEEP_CHAIN',
  ]);
});

test('preserves side effects, mutations, live bindings, and unsafe class features', t => {
  const { build, read } = makeApp(t, {
    'main.js': `
      import { count, bump, read } from './state';
      require('./shim');
      const getter = read();
      globalThis.before = [count, getter()];
      bump();
      globalThis.after = [count, getter()];
    `,
    'shim.js': `module.exports = {};`,
    'state.js': `
      let writtenOnly = 0;
      writtenOnly = 7;
      globalThis.writtenCheck = writtenOnly;

      const initEffect = globalThis.log.push('init');
      class StaticBlock { static { globalThis.log.push('static-block'); } }
      class StaticField { static x = globalThis.log.push('static-field'); }
      class ComputedKey { [globalThis.log.push('computed-key')]() {} }
      class Base {}
      class Derived extends (globalThis.log.push('extends'), Base) {}

      export let count = 1;
      export function bump() { count += 1; }
      export function read() { return () => count; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const ctx = { log: [] };
  runInNewContext(read(), ctx);
  assert.deepEqual(Array.from(ctx.log), [
    'init', 'static-block', 'static-field', 'computed-key', 'extends',
  ]);
  assert.equal(ctx.writtenCheck, 7);
  assert.equal(ctx.before[0], 1);
  assert.equal(ctx.before[1], 1);
  assert.equal(ctx.after[0], 2);
  assert.equal(ctx.after[1], 2);
});

test('preserves TDZ ReferenceErrors for forward lexical references and typeof', t => {
  for (const [label, body] of [
    ['value ref', 'const early = late; const late = 1; export const ok = 1;'],
    ['typeof ref', 'const early = typeof late; const late = 1; export const ok = 1;'],
    ['pure callee ref', 'const early = /*#__PURE__*/ lateFn(); const lateFn = () => 1; export const ok = 1;'],
    ['shadowed ctor', 'const early = /*#__PURE__*/ new Set(); const Set = class {}; export const ok = 1;'],
  ]) {
    const { build, read } = makeApp(t, {
      'main.js': `import { ok } from './tdz'; require('./shim'); globalThis.result = ok;`,
      'shim.js': `module.exports = {};`,
      'tdz.js': body,
    });

    test('pure annotations preserve getter reads, sequence effects and throwing arguments', t => {
      const { build, read, write } = makeApp(t, {
        'main.js': `import { ok } from './lib'; globalThis.result = ok;`,
        'shim.js': `Object.defineProperty(exports, 'make', {
          get() { globalThis.log.push('import'); return () => 1; }
        });`,
        'lib.js': `
          import { make } from './shim';
          const obj = { get fn() { globalThis.log.push('member'); return () => 2; } };
          const a = /*#__PURE__*/ obj.fn();
          const b = /*#__PURE__*/ make();
          const c = (() => 1, globalThis.log.push('sequence'));
          const d = /*#__PURE__*/ (() => 2, (globalThis.log.push('callee'), () => 3))();
          export const ok = 42;`,
      });
      const result = build('--minify');
      assert.equal(result.status, 0, result.stderr);
      const ctx = { log: [] };
      runInNewContext(read(), ctx);
      assert.deepEqual(ctx.log, ['member', 'import', 'sequence', 'callee']);
      for (const init of ['+1n', '/*#__PURE__*/ f(+0x1n)', '/*#__PURE__*/ f(null.value)']) {
        write('lib.js', `require('./shim'); function f() {} const dead = ${init}; export const ok = 42;`);
        const res = build('--minify');
        assert.equal(res.status, 0, res.stderr);
        assert.throws(() => runInNewContext(read(), {}), { name: 'TypeError' }, init);
      }
    });
    const res = build('--minify');
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    assert.throws(() => runInNewContext(read(), {}), /Cannot access|before initialization/, label);
  }
});

test('handles template literal \\u escapes safely without disabling shaking', t => {
  const { build, read } = makeApp(t, {
    'main.js': `import { format, bullet } from './tpl'; require('./shim'); globalThis.result = [format(65), bullet('abc')];`,
    'shim.js': `module.exports = {};`,
    'tpl.js': `
      const deadInTplMod = 'TPL_DEAD_SENTINEL';
      export function format(code) { return \`\\\\u\${code.toString(16)}\`; }
      export function bullet(s) { return \`\${s.slice(0, 1)}\${"\\u2022".repeat(s.length - 1)}\`; }
      export function unused() { return deadInTplMod; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const script = read();
  assert.ok(!script.includes('TPL_DEAD_SENTINEL'));
  const ctx = {};
  runInNewContext(script, ctx);
  assert.deepEqual(Array.from(ctx.result), ['\\u41', 'a••']);

  const escaped = makeApp(t, {
    'main.js': `import { val } from './esc'; require('./shim'); globalThis.result = val();`,
    'shim.js': `module.exports = {};`,
    'esc.js': `
      export function val() { return \`\${/\\u/.source}\`; }
      export const extra = 'KEEP_ON_BAIL';
    `,
  });
  const res2 = escaped.build('--minify');
  assert.equal(res2.status, 0, res2.stderr);
  const script2 = escaped.read();
  assert.ok(script2.includes('KEEP_ON_BAIL'));
  const ctx2 = {};
  runInNewContext(script2, ctx2);
  assert.equal(ctx2.result, '\\u');
});

test('preserves ASI separation, CJS/namespace/cycle/lazy fallbacks, legal comments, and sourcemaps', async t => {
  const { build, read } = makeApp(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `
      import * as ns from './ns';
      import { read as readCycle } from './cycle';
      import { ok } from './asi';
      import { live } from './legal';
      globalThis.loadLazy = () => import('./lazy');
      globalThis.result = [ns.second(), readCycle(), ok, live, Object.keys(require('./cjs'))];
    `,
    'ns.js': `export let first = 1; export function second() { return first; }`,
    'cycle.js': `import { next } from './next'; export function read() { return next(); } export function end() { return 'cycle'; }`,
    'next.js': `import { end } from './cycle'; export function next() { return end(); }`,
    'asi.js': `
      const obj = { ok: 1 }
      const dead = () => 'ASI_DEAD';
      export function unusedDead() { return dead(); }
      (globalThis.asiLog || (globalThis.asiLog = [])).push(obj.ok);
      export const ok = obj.ok;
    `,
    'legal.js': `
      /*! keep-license */
      const keptWithLicense = 'LEGAL_KEEP';
      const deadAfter = 'LEGAL_DEAD';
      export const live = keptWithLicense;
    `,
    'cjs.js': `
      globalThis.cjsRan = true;
      exports.a = 1;
      exports.b = 2;
    `,
    'lazy.js': `
      import { used } from './lazy-dep';
      export const lazyVal = used();
    `,
    'lazy-dep.js': `
      const deadLazy = 'LAZY_DEAD';
      export function used() { return 'LAZY_OK'; }
      export function unused() { return deadLazy; }
    `,
  });
  const res = build('--minify');
  assert.equal(res.status, 0, res.stderr);
  const mainScript = read('bundle.js');
  assert.ok(!mainScript.includes('ASI_DEAD'));
  assert.ok(!mainScript.includes('LEGAL_DEAD'));
  assert.ok(mainScript.includes('/*! keep-license */'));
  assert.ok(!read('chunk-lazy.js').includes('LAZY_DEAD'));

  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(mainScript, ctx);
  assert.equal(ctx.cjsRan, true);
  assert.deepEqual(structuredClone(ctx.result), [1, 'cycle', 1, 'LEGAL_KEEP', ['a', 'b']]);
  assert.deepEqual(Array.from(ctx.asiLog), [1]);
  assert.equal((await ctx.loadLazy()).lazyVal, 'LAZY_OK');

  const mapped = build('--minify', '--sourcemap');
  assert.equal(mapped.status, 0, mapped.stderr);
  assert.ok(JSON.parse(read('bundle.js.map')).mappings);
});
