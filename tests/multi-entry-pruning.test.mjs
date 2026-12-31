import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { constants, runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { cli as currentCli, makeProject, standaloneEnv, writeFiles } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const cli = process.env.FLOW_TEST_CLI || currentCli;
const fixture = fileURLToPath(new URL('./fixtures/multi-entry-pruning', import.meta.url));
const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';

function payload(index) {
  let state = (0x12345678 ^ index) >>> 0;
  let value = '';
  for (let i = 0; i < 2048; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    value += alphabet[(state >>> 24) & 63];
  }
  return value;
}

function project(t, stars) {
  const files = {};
  for (const file of readdirSync(fixture)) files[file] = readFileSync(join(fixture, file), 'utf8');
  if (stars) {
    files['main.js'] += `\nimport { starLive } from './stars'; globalThis.star = starLive;`;
  }
  for (let i = 0; i < 32; i++) {
    files['barrel.js'] += `\nexport { cold${i} } from './cold${i}';`;
    files[`cold${i}.js`] = `export const cold${i} = 'COLD_MARKER_${i}_${payload(i)}';`;
  }
  return makeProject(t, files, 'flow-multi-pruning-');
}

function build(dir, flags, entries = ['main', 'search', 'mock'], runtime = false) {
  const args = ['build'];
  for (const entry of entries) args.push('--entry', `${entry}=${entry}.js`);
  args.push('--library', 'umd');
  for (const entry of entries) {
    args.push('--global', `${entry}=Fixture.${entry[0].toUpperCase() + entry.slice(1)}`);
  }
  if (runtime) args.push('--runtime', 'fixture');
  const result = spawnSync(cli, [...args, '--minify', ...flags],
    { cwd: dir, env: standaloneEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function evaluate(dir, stars, order = ['search', 'mock', 'main']) {
  const context = { events: [] };
  for (const name of order) {
    runInNewContext(readFileSync(join(dir, 'dist', `${name}.js`), 'utf8'), context);
  }
  assert.deepEqual(Object.keys(context.Fixture.Main), ['main']);
  assert.deepEqual(Object.keys(context.Fixture.Search), ['getSearch']);
  assert.deepEqual(Object.keys(context.Fixture.Mock), ['getShared']);
  const shared = context.Fixture.Mock.getShared();
  assert.equal(context.Fixture.Search.getSearch()[0], shared);
  assert.equal(context.Fixture.Search.getSearch()[1], shared);
  assert.equal(context.Fixture.Main.main()[0], shared);
  assert.equal(context.Fixture.Main.main()[1], shared);
  assert.equal(context.Fixture.Main.main()[2], 'CJS_LIVE');
  assert.deepEqual(context.events, ['effect']);
  assert.equal(context.star, stars ? 'STAR_LIVE' : undefined);
}

const originalTokens = {
  main: { line: 3, tokens: { main: 16, live: 33, shared: 41, legacy: 49 } },
  search: { line: 2, tokens: { getSearch: 16, search: 38, shared: 48 } },
  mock: { line: 2, tokens: { getShared: 16, shared: 37 } },
};

function assertSourceMap(script, map, name, stars) {
  const mappings = decodeSourceMapV3(map);
  const generated = script.split(/\r\n|[\r\n\u2028\u2029]/);
  const sources = map.sourcesContent.map(content => content.split(/\r\n|[\r\n\u2028\u2029]/));
  for (const entry of mappings) {
    assert.ok(entry.genLine < generated.length && entry.genCol <= generated[entry.genLine].length,
      `${name}: generated position ${entry.genLine + 1}:${entry.genCol} is out of range`);
    const line = sources[entry.srcIdx][entry.origLine];
    assert.ok(entry.origCol <= line.length,
      `${name}: ${map.sources[entry.srcIdx]}:${entry.origLine + 1}:${entry.origCol} exceeds line length ${line.length}`);
  }

  const source = map.sources.findIndex(path => path.endsWith(`/${name}.js`));
  assert.notEqual(source, -1);
  const { line, tokens } = originalTokens[name];
  for (const [token, column] of Object.entries(tokens)) {
    const matches = mappings.filter(entry => entry.srcIdx === source && entry.origLine === line &&
      entry.origCol === column && entry.name === token);
    assert.equal(matches.length, 1, `${name}: missing exact ${token} mapping at ${line + 1}:${column}`);
    assert.equal(sources[source][line].slice(column, column + token.length), token);
    assert.match(generated[matches[0].genLine].slice(matches[0].genCol), /^[A-Za-z_$][A-Za-z0-9_$]*/);
  }
  if (!stars && (name === 'main' || name === 'search')) {
    const token = name === 'main' ? 'legacy' : 'shared';
    const entry = mappings.find(entry => entry.srcIdx === source && entry.name === token);
    const member = name === 'main' ? '.default' : '.shared';
    const reference = generated[entry.genLine].slice(entry.genCol);
    assert.equal(reference.match(/^[A-Za-z_$][\w$]*(\.\w+)/)?.[1], member);
  }
  return mappings;
}

for (const stars of [false, true]) {
  test(`named multi-entry ESM barrels prune cold branches ${stars ? 'outside an unrelated star barrel' : 'without any star barrels'}`, t => {
    const { dir } = project(t, stars);
    for (const flags of [['--sourcemap'], []]) {
      const result = build(dir, flags);
      for (const first of ['main', 'search', 'mock']) {
        const rest = ['main', 'search', 'mock'].filter(name => name !== first);
        evaluate(dir, stars, [first, ...rest]);
        evaluate(dir, stars, [first, ...rest.reverse()]);
      }
      for (const name of ['main', 'search', 'mock']) {
        const script = readFileSync(join(dir, 'dist', `${name}.js`), 'utf8');
        const raw = Buffer.byteLength(script);
        const gzip = gzipSync(script, { level: 9 }).length;
        if (process.env.FLOW_BUNDLE_BENCHMARK) t.diagnostic(`${flags.length ? 'mapped' : 'plain'} ${name}: ${raw} raw / ${gzip} gzip`);
        assert.equal(/COLD_MARKER_|SHARED_COLD|EFFECT_COLD|STAR_COLD/.test(script), false, `${name} retains cold code`);
        assert.ok(raw < 12_000, `${name}: ${raw} raw bytes`);
        assert.ok(gzip < 4_000, `${name}: ${gzip} gzip bytes`);
        if (flags.length) {
          const map = JSON.parse(readFileSync(join(dir, 'dist', `${name}.js.map`), 'utf8'));
          assert.ok(map.sources.some(path => path.endsWith('/shared.js')));
          assert.ok(map.sources.some(path => path.endsWith('/effect.js')));
          assert.ok(!map.sources.some(path => /\/cold\d+\.js$/.test(path)));
          assert.doesNotMatch(map.sourcesContent.join('\n'), /COLD_MARKER_|STAR_COLD/);
          const source = map.sources.findIndex(path => path.endsWith('/shared.js'));
          const mappings = assertSourceMap(script, map, name, stars);
          assert.ok(mappings.some(entry => entry.srcIdx === source && entry.name === 'shared'));
          if (name === 'main') assert.ok(map.sources.some(path => path.endsWith('/legacy.js')));
        }
      }
      assert.match(result.stdout, /Flow built 1[0-9] modules/);
    }
  });
}

test('retained factories still execute startup reads of locals and imports', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `import './start'; export const ok = true;`,
    'start.js': `import { label } from './dep'; const prefix = 'started:'; globalThis.events.push(prefix + label()); export const dead = 0;`,
    'dep.js': `export function label() { return 'yes'; }`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const ctx = { events: [] };
    runInNewContext(readFileSync(join(dir, 'dist/main.js'), 'utf8'), ctx);
    assert.deepEqual(ctx.events, ['started:yes']);
  }
});

test('unused star paths preserve transitive effects in source order', t => {
  for (const sideEffects of [['./effects/*.js'], false]) {
    const { dir } = makeProject(t, {
      'package.json': JSON.stringify({ sideEffects }),
      'main.js': `import { hot } from './root'; export const value = hot;`,
      'root.js': `export * from './other'; export * from './hot';`,
      'other.js': `export * from './effects/first';`,
      'effects/first.js': `globalThis.events.push('first'); export const cold = 0;`,
      'hot.js': `globalThis.events.push('second'); export const hot = 42;`,
    });
    for (const flags of [[], ['--sourcemap']]) {
      build(dir, flags, ['main']);
      const ctx = { events: [] };
      runInNewContext(readFileSync(join(dir, 'dist/main.js'), 'utf8'), ctx);
      assert.deepEqual(ctx.events, ['first', 'second']);
    }
  }
});

test('cyclic named demand preserves observable getters in otherwise unused PURE calls', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `import { live } from './root'; export function main() { return live(); }`,
    'root.js': `export * from './live'; export const anchor = 5;`,
    'live.js': `import { anchor } from './root'; import { make } from './cjs';
      const unused = /*#__PURE__*/ make(); export function live() { return anchor; }`,
    'cjs.js': `Object.defineProperty(exports, 'make', {get(){ globalThis.events.push('read'); return () => 1; }});`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const ctx = { events: [] };
    runInNewContext(readFileSync(join(dir, 'dist/main.js'), 'utf8'), ctx);
    assert.equal(ctx.Fixture.Main.main(), 5);
    assert.deepEqual(ctx.events, ['read']);
  }
});

test('a late namespace read through cyclic stars exposes all live bindings', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `import { read } from './root'; export function main() { return read(); }`,
    'root.js': `export * from './bridge'; export * from './state';`,
    'bridge.js': `export * from './root'; export * from './reader';`,
    'reader.js': `import * as ns from './root';
      export function read() { ns.tick(); return [Object.keys(ns).sort(), ns.value]; }`,
    'state.js': `export let value = 0; export function tick() { value++; } export const extra = true;`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const ctx = {};
    runInNewContext(readFileSync(join(dir, 'dist/main.js'), 'utf8'), ctx);
    for (const value of [1, 2]) {
      assert.deepEqual(structuredClone(ctx.Fixture.Main.main()), [['extra', 'read', 'tick', 'value'], value]);
    }
  }
});

test('cyclic PURE arguments still read uninitialized imports at startup', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `import { live } from './root'; export function main() { return live(); }`,
    'root.js': `export const value = 1; export * from './other';`,
    'other.js': `import { value } from './root'; function make(arg) { return arg; }
      const unused = /*#__PURE__*/ make(value); export function live() { return value; }`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const script = readFileSync(join(dir, 'dist/main.js'), 'utf8');
    assert.throws(() => runInNewContext(script, {}), { name: 'ReferenceError', message: /before initialization/ });
  }
});

test('a star back-edge does not create a second definition or expose cold branches', t => {
  for (const reverse of [false, true]) {
    const stars = ['cold', 'live', 'anchor'];
    if (reverse) stars.reverse();
    const { dir } = makeProject(t, {
      'package.json': '{"sideEffects":false}',
      'main.js': `import { ${reverse ? 'tick, live' : 'live, tick'} } from './root';
        export function main() { const before = live(); tick(); return [before, live()]; }`,
      'root.js': stars.map(name => `export * from './${name}';`).join('\n'),
      'live.js': `import { anchor } from './root'; export function live() { return anchor; }`,
      'anchor.js': `export let anchor = 'LIVE'; export function tick() { anchor += '!'; }`,
      'cold.js': `import { anchor } from './root'; export const cold = 'UNRELATED_COLD_MARKER';
        export function coldFunction() { return anchor; }
        export * from './cold-only'; export * from './root';`,
      'cold-only.js': `export const coldOnly = 'UNRELATED_LEAF_MARKER';`,
    });
    for (const flags of [[], ['--sourcemap']]) {
      build(dir, flags, ['main']);
      const script = readFileSync(join(dir, 'dist/main.js'), 'utf8');
      const ctx = {};
      runInNewContext(script, ctx);
      assert.deepEqual(Array.from(ctx.Fixture.Main.main()), ['LIVE', 'LIVE!']);
      assert.doesNotMatch(script, /UNRELATED_(COLD|LEAF)_MARKER/);
    }
  }
});

test('cyclic star barrels route late named demand and prune unrelated branches', t => {
  for (const late of [false, true]) {
    const { dir } = makeProject(t, {
      'package.json': '{"name":"cyclic-star-fixture","sideEffects":false}',
      'main.js': `import { live } from './root'; export function main() { return live(); }`,
      'root.js': `export * from './live'; export * from './phantom'; export * from './cold'; export * from './types'; export * from './anchor'; export * from './unrelated';`,
      'live/index.js': `export * from './live';`,
      'live/live.js': `import { anchor${late ? ', secondary' : ''} } from '../root';
        export function live() { return 'LIVE:' + anchor${late ? " + ':' + secondary()" : ''}; }`,
      'cold/index.js': `export * from './heavy';`,
      'cold/heavy.js': `import { anchor, phantom } from '../root';
        const coldValue = phantom();
        export const cold = 'UNUSED_COLD';
        export function secondary() { return 'COLD_MARKER:' + anchor + ':' + coldValue; }`,
      'anchor.js': `export const anchor = 'ANCHOR';`,
      'phantom.js': `export function phantom() { globalThis.calls++; return 'PHANTOM_MARKER'; }`,
      'unrelated.js': `export * from './leaf';`,
      'leaf.js': `export const unused = 'UNRELATED_LEAF';`,
      'types.ts': `export interface TypeOnly { value: string }`,
    }, 'flow-cyclic-stars-');
    for (const flags of [[], ['--sourcemap']]) {
      const result = build(dir, flags, ['main']);
      const script = readFileSync(join(dir, 'dist', 'main.js'), 'utf8');
      const context = { calls: 0 };
      runInNewContext(script, context);
      assert.equal(context.Fixture.Main.main(), late ? 'LIVE:ANCHOR:COLD_MARKER:ANCHOR:PHANTOM_MARKER' : 'LIVE:ANCHOR');
      assert.equal(context.calls, 1);
      assert.equal(script.includes('COLD_MARKER'), late);
      assert.doesNotMatch(script, /UNUSED_COLD|UNRELATED_LEAF/);
      assert.match(result.stdout, /Flow built [0-9]+ modules/);
      if (flags.length) {
        const map = JSON.parse(readFileSync(join(dir, 'dist', 'main.js.map'), 'utf8'));
        assert.ok(map.sources.some(path => path.endsWith('/cold/heavy.js')));
        assert.ok(map.sources.some(path => path.endsWith('/phantom.js')));
        assert.ok(!map.sources.some(path => path.endsWith('/leaf.js')));
        assert.equal(map.sources.some(path => path.endsWith('/types.ts')), false);
      }
    }
  }
});

test('cyclic star barrels distinguish class template receivers from wrapper observers', async t => {
  for (const [body, observes] of [
    ['class Worker { run = () => `/${this.endpoint}`; }', false],
    ['class Worker { run = () => `/${`nested/${this.endpoint}`}`; }', false],
    ['class Worker { run() { return `/${this.endpoint}`; } }', false],
    ['class Worker { run = () => "/" + this.endpoint; }', false],
    ['globalThis.keys = `${Object.keys(this).sort()}`;', true],
  ]) {
    const { dir } = makeProject(t, {
      'package.json': '{"sideEffects":false}',
      'main.js': `import { live } from './root'; export function main() { return live(); }`,
      'root.js': `export * from './live'; export * from './cold'; export * from './cold-only'; export * from './anchor';`,
      'live.js': `import { anchor } from './root'; export function live() { return anchor; }`,
      'anchor.js': `export const anchor = 'LIVE';`,
      'cold.js': `import { anchor } from './root'; ${body} export function cold() { return anchor; }`,
      'cold-only.js': `export const marker = 'UNRELATED_COLD_MARKER';`,
    });
    for (const flags of [[], ['--sourcemap'], ['--async-library'], ['--async-library', '--sourcemap']]) {
      const result = build(dir, flags, ['main']);
      const script = readFileSync(join(dir, 'dist/main.js'), 'utf8');
      const ctx = {};
      runInNewContext(script, ctx);
      const api = flags.includes('--async-library') ? await ctx.Fixture.Main.ready : ctx.Fixture.Main;
      assert.equal(api.main(), 'LIVE');
      if (observes) assert.equal(ctx.keys, 'cold');
      assert.match(result.stdout, observes ? /Flow built 6 modules/ : /Flow built 5 modules/, body);
      assert.equal(script.includes('UNRELATED_COLD_MARKER'), observes, body);
      if (flags.includes('--sourcemap')) {
        const map = JSON.parse(readFileSync(join(dir, 'dist/main.js.map'), 'utf8'));
        assert.equal(map.sources.some(path => path.endsWith('/cold-only.js')), observes, body);
      }
    }
  }
});

test('cyclic star barrels preserve startup effects when the package opts in', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"name":"cyclic-star-effects","sideEffects":true}',
    'main.js': `import { live } from './root'; export function main() { return live(); }`,
    'root.js': `export * from './live'; export * from './cold'; export * from './anchor';`,
    'live/index.js': `export * from './live';`,
    'live/live.js': `import { anchor } from '../root'; export function live() { return anchor; }`,
    'cold/index.js': `export * from './heavy';`,
    'cold/heavy.js': `import { anchor } from '../root'; globalThis.coldEffect = 'EFFECT';
      export function cold() { return anchor; }`,
    'anchor.js': `export const anchor = 'ANCHOR';`,
  }, 'flow-cyclic-effects-');
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const script = readFileSync(join(dir, 'dist', 'main.js'), 'utf8');
    const context = {};
    runInNewContext(script, context);
    assert.equal(context.Fixture.Main.main(), 'ANCHOR');
    assert.equal(context.coldEffect, 'EFFECT');
  }
});

test('minified UMD import mappings preserve aliases, shorthand and UTF-16 columns', t => {
  const source = [
    "import { value as extraordinarilyLongLocalName } from './dep';",
    "import shorter from './other';",
    "export function main() { const text = '\u{1F680}'; return [extraordinarilyLongLocalName, shorter, { shorter }, text]; }",
  ].join('\n');
  const { dir } = makeProject(t, {
    'main.js': source,
    'dep.js': 'export const value = 42;',
    'other.js': 'export default 7;',
  }, 'flow-multi-import-maps-');
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['main']);
    const script = readFileSync(join(dir, 'dist', 'main.js'), 'utf8');
    const context = {};
    runInNewContext(script, context);
    const value = context.Fixture.Main.main();
    assert.equal(value.length, 4);
    assert.equal(value[0], 42);
    assert.equal(value[1], 7);
    assert.deepEqual(Object.keys(value[2]), ['shorter']);
    assert.equal(value[2].shorter, 7);
    assert.equal(value[3], '\u{1F680}');
    if (!flags.length) continue;
    const map = JSON.parse(readFileSync(join(dir, 'dist', 'main.js.map'), 'utf8'));
    const mappings = decodeSourceMapV3(map);
    const index = map.sources.findIndex(path => path.endsWith('/main.js'));
    assert.notEqual(index, -1);
    const line = source.split('\n')[2];
    const short = line.indexOf('shorter');
    const shorthand = line.indexOf('shorter', short + 1);
    for (const [token, column] of [
      ['extraordinarilyLongLocalName', line.indexOf('extraordinarilyLongLocalName')],
      ['shorter', short],
      ['shorter', shorthand],
    ]) {
      const match = mappings.find(entry => entry.srcIdx === index && entry.origLine === 2 &&
        entry.origCol === column && entry.name === token);
      assert.ok(match, `missing ${token} at 3:${column}`);
      assert.equal(line.slice(column, column + token.length), token);
      assert.match(script.split('\n')[match.genLine].slice(match.genCol), /^[A-Za-z_$][A-Za-z0-9_$]*/);
    }
  }
});

test('a native import after a rewritten binding maps to its original UMD column', async t => {
  const line = 'export function load() { return [value, import(`data:text/javascript,export default ${value}`)]; }';
  const { dir } = makeProject(t, {
    'main.js': `import { value } from './dep';\n${line}`,
    'dep.js': 'export const value = 42;',
  });
  build(dir, ['--sourcemap'], ['main']);
  const script = readFileSync(join(dir, 'dist', 'main.js'), 'utf8');
  const map = JSON.parse(readFileSync(join(dir, 'dist', 'main.js.map'), 'utf8'));
  const source = map.sources.findIndex(path => path.endsWith('/main.js'));
  const entry = decodeSourceMapV3(map).find(m => m.srcIdx === source && m.origLine === 1 &&
    m.origCol === line.indexOf('import('));
  assert.ok(entry);
  assert.ok(script.split('\n')[entry.genLine].slice(entry.genCol).startsWith('import('));
  const context = {};
  runInNewContext(script, context, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  const [value, loaded] = context.Fixture.Main.load();
  assert.equal(value, 42);
  assert.equal((await loaded).default, value);
});

test('readiness prunes only when every entry is synchronous and the runtime is private', async t => {
  for (const mode of ['sync', 'mixed', 'explicit']) {
    const { dir } = project(t, false);
    if (mode === 'mixed') {
      writeFiles(dir, {
        'search.js': `import { search, shared } from './barrel'; import { status } from './service';
          export function getSearch() { return [search(), shared, status]; }`,
        'service.js': `export const status = await Promise.resolve('ready');`,
      });
    }
    for (const flags of [['--async-library'], ['--async-library', '--sourcemap']]) {
      build(dir, flags, ['main', 'search'], mode === 'explicit');
      const ctx = { events: [] };
      for (const name of ['main', 'search']) {
        const script = readFileSync(join(dir, `dist/${name}.js`), 'utf8');
        assert.equal(script.includes('COLD_MARKER_'), mode !== 'sync', name);
        if (flags.includes('--sourcemap')) {
          const map = JSON.parse(readFileSync(join(dir, `dist/${name}.js.map`), 'utf8'));
          assert.equal(map.sources.some(path => /\/cold\d+\.js$/.test(path)), mode !== 'sync');
          if (mode === 'sync') assertSourceMap(script, map, name, false);
        }
        runInNewContext(script, ctx);
      }
      assert.deepEqual(ctx.events, []);
      const main = await ctx.Fixture.Main.ready;
      const search = await ctx.Fixture.Search.ready;
      assert.equal(main.main()[0], search.getSearch()[0]);
      if (mode === 'mixed') assert.equal(search.getSearch()[2], 'ready');
      assert.deepEqual(ctx.events, ['effect']);
    }
  }
});

test('an explicit library runtime preserves ESM exports across separately built entries', t => {
  const { dir } = project(t, false);
  for (const flags of [[], ['--sourcemap']]) {
    build(dir, flags, ['search'], true);
    build(dir, flags, ['main'], true);
    build(dir, flags, ['mock'], true);
    evaluate(dir, false);
    evaluate(dir, false, ['main', 'mock', 'search']);
  }
});

test('a CommonJS observer in another entry retains all shared ESM exports', t => {
  const { dir } = project(t, false);
  writeFiles(dir, {
    'mock.js': `const ns = require('./barrel'); export function getShared() { return ns.shared; }
      export function keys() { return Object.keys(ns).sort(); }`,
  });
  for (const flags of [['--sourcemap'], []]) {
    build(dir, flags);
    for (const order of [['search', 'mock', 'main'], ['main', 'mock', 'search']]) {
      const context = { events: [] };
      for (const name of order) runInNewContext(readFileSync(join(dir, 'dist', `${name}.js`), 'utf8'), context);
      assert.equal(context.Fixture.Main.main()[0], context.Fixture.Mock.getShared());
      assert.equal(context.Fixture.Search.getSearch()[0], context.Fixture.Mock.getShared());
      assert.ok(context.Fixture.Mock.keys().includes('cold31'));
      assert.ok(context.Fixture.Mock.keys().includes('unusedShared') === false);
      assert.deepEqual(context.events, ['effect']);
    }
  }
});

test('closed data tables keep shared leaf instances across named outputs', t => {
  const { dir } = makeProject(t, {
    'package.json': '{"name":"data-table-fixture","sideEffects":false}',
    'main.js': `import table from './table'; import leaf from './en'; export function get() { return [table, leaf]; }`,
    'search.js': `import table from './table'; import leaf from './en'; export function get() { return [table, leaf]; }`,
    'en.js': `var data = {}; data = { ok: 'Yes' }; export { data as default };`,
    'fr.js': `const data = { ok: 'Oui' }; export { data as default };`,
    'table.js': `import en from './en'; import fr from './fr';
      var table = {}; table = { en, fr, again: en }; export { table as default };`,
  }, 'flow-multi-records-');
  for (const flags of [['--sourcemap'], []]) {
    build(dir, flags, ['main', 'search']);
    const context = {};
    for (const name of ['search', 'main']) runInNewContext(readFileSync(join(dir, 'dist', `${name}.js`), 'utf8'), context);
    const [search, searchLeaf] = context.Fixture.Search.get();
    const [main, mainLeaf] = context.Fixture.Main.get();
    assert.equal(search, main);
    assert.equal(searchLeaf, mainLeaf);
    assert.equal(search.en, searchLeaf);
    assert.equal(search.again, searchLeaf);
    assert.equal(search.fr.ok, 'Oui');
  }
});

test('default runtimes isolate separately built entry sets', t => {
  const { dir } = project(t, false);
  build(dir, [], ['search']);
  build(dir, [], ['main']);
  const context = { events: [] };
  for (const name of ['search', 'main']) runInNewContext(readFileSync(join(dir, 'dist', `${name}.js`), 'utf8'), context);
  assert.notEqual(context.Fixture.Search.getSearch()[0], context.Fixture.Main.main()[0]);
  assert.deepEqual(context.events, ['effect', 'effect']);
});
