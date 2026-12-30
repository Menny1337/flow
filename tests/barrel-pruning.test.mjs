import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { decodeSourceMapV3 } from './source-map.mjs';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));
const modes = [[], ['--sourcemap']];

function app(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-barrel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, source) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), source);
  };
  for (const [file, source] of Object.entries({
    'package.json': '{"name":"barrel-fixture","sideEffects":false}',
    'legacy.js': 'module.exports = 1;',
    ...files,
  })) write(file, source);
  const build = (...flags) => {
    const result = spawnSync(cli, ['build', 'main.js', '--minify', ...flags], {
      cwd: dir, env: { PATH: '' }, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const read = (file = 'bundle.js') => readFileSync(join(dir, 'dist', file), 'utf8');
  return { write, build, read };
}

function evaluate(read, globals = {}) {
  runInNewContext(read(), globals);
  return globals;
}

function mapped(read) {
  return JSON.parse(read('bundle.js.map'));
}

test('mixed multi-star barrels prune unused branches in plain and mapped builds', t => {
  const { build, read } = app(t, {
    'main.js': `import { used } from './barrel'; import legacy from './legacy';
      globalThis.result = [used, legacy];`,
    'barrel.js': `export * from './one'; export * from './two';
      export { default as utility } from './utility';`,
    'one.js': `export const used = 42;`,
    'two.js': `export const unused = 'UNUSED_MARKER';`,
    'utility.js': `export default 1;`,
  });
  for (const flags of modes) {
    const result = build(...flags);
    assert.match(result.stdout, /Flow built 4 modules/);
    const script = read();
    assert.doesNotMatch(script, /UNUSED_MARKER|\.\/two|\.\/utility/);
    assert.deepEqual(structuredClone(evaluate(read).result), [42, 1]);
    if (flags.length) {
      const map = mapped(read);
      assert.deepEqual(map.sources.map(source => source.split('/').at(-1)).sort(),
        ['barrel.js', 'legacy.js', 'main.js', 'one.js']);
      assert.doesNotMatch(map.sourcesContent.join('\n'), /UNUSED_MARKER/);
      assert.ok(decodeSourceMapV3(map).some(entry => map.sources[entry.srcIdx].endsWith('/one.js')));
    }
  }
});

test('mixed barrels forward named demand to later and nested stars and retain a live utility', t => {
  const { build, read } = app(t, {
    'main.js': `import { later, utility } from './barrel'; import legacy from './legacy';
      globalThis.result = [later, utility, legacy];`,
    'barrel.js': `export * from './first'; export * from './nested';
      export { default as utility } from './utility'; export * from './last';`,
    'first.js': `export const unused = 'FIRST_MARKER';`,
    'nested.js': `export * from './middle'; export * from './later';`,
    'middle.js': `export const unusedMiddle = 'MIDDLE_MARKER';`,
    'later.js': `export const later = 'LATER_LIVE'; export const extra = 'EXTRA_MARKER';`,
    'last.js': `export const unusedLast = 'LAST_MARKER';`,
    'utility.js': `export default 'UTILITY_LIVE';`,
  });
  for (const flags of modes) {
    build(...flags);
    const script = read();
    assert.doesNotMatch(script, /FIRST_MARKER|MIDDLE_MARKER|LAST_MARKER/);
    assert.doesNotMatch(script, /\.\/(?:first|middle|last)/);
    assert.deepEqual(structuredClone(evaluate(read).result), ['LATER_LIVE', 'UTILITY_LIVE', 1]);
    if (flags.length) {
      const map = mapped(read);
      assert.ok(map.sources.some(source => source.endsWith('/later.js')));
      assert.ok(map.sources.some(source => source.endsWith('/utility.js')));
      assert.ok(decodeSourceMapV3(map).length);
    }
  }
});

test('namespace and CommonJS observers retain all mixed barrel exports', t => {
  const { write, build, read } = app(t, {
    'barrel.js': `export * from './one'; export * from './two';
      export { default as utility } from './utility';`,
    'one.js': `export const first = 'FIRST';`,
    'two.js': `export const second = 'SECOND';`,
    'utility.js': `export default 'UTILITY';`,
  });
  for (const flags of modes) {
    for (const [source, expression] of [
      [`import * as ns from './barrel'; import legacy from './legacy';`, 'ns'],
      [`import { first } from './barrel'; import legacy from './legacy'; const ns = require('./barrel');`, 'ns'],
    ]) {
      write('main.js', `${source} globalThis.result = ${expression};`);
      build(...flags);
      const result = evaluate(read).result;
      assert.deepEqual(Object.keys(result).sort(), ['first', 'second', 'utility']);
      assert.deepEqual([result.first, result.second, result.utility], ['FIRST', 'SECOND', 'UTILITY']);
    }
  }
});

test('an explicit re-export can prune an entirely cold nested star barrel', t => {
  const { build, read } = app(t, {
    'main.js': `import { utility } from './barrel'; import legacy from './legacy';
      globalThis.result = [utility, legacy];`,
    'barrel.js': `export * from './cold'; export { default as utility } from './utility';`,
    'cold.js': `export * from './left'; export * from './right';`,
    'left.js': `export const left = 'COLD_LEFT';`,
    'right.js': `export const right = 'COLD_RIGHT';`,
    'utility.js': `module.exports = 'CJS_UTILITY';`,
  });
  for (const flags of modes) {
    const result = build(...flags);
    assert.match(result.stdout, /Flow built 4 modules/);
    assert.doesNotMatch(read(), /COLD_LEFT|COLD_RIGHT|\.\/(?:cold|left|right)/);
    assert.deepEqual(structuredClone(evaluate(read).result), ['CJS_UTILITY', 1]);
  }
});

test('unknown CommonJS stars retain possible named exports without keeping known cold branches', t => {
  const { build, read } = app(t, {
    'main.js': `import { dynamic } from './barrel'; import legacy from './legacy';
      globalThis.result = [dynamic, legacy];`,
    'barrel.js': `export * from './known'; export * from './unknown';`,
    'known.js': `export const known = 'KNOWN_COLD';`,
    'unknown.js': `module.exports = { dynamic: 'CJS_STAR' };`,
  });
  for (const flags of modes) {
    build(...flags);
    assert.doesNotMatch(read(), /KNOWN_COLD|\.\/known/);
    assert.deepEqual(structuredClone(evaluate(read).result), ['CJS_STAR', 1]);
  }
});

test('ambiguous stars, explicit overrides and cycles stay conservative', t => {
  const { write, build, read } = app(t, {
    'main.js': `import { same, explicit, value } from './barrel'; import legacy from './legacy';
      globalThis.result = [same, explicit, value];`,
    'barrel.js': `export * from './left'; export * from './right';
      export { explicit } from './utility';`,
    'left.js': `export const same = 'LEFT'; export const value = 'VALUE';`,
    'right.js': `export const same = 'RIGHT'; export const explicit = 'SHADOWED';`,
    'utility.js': `export const explicit = 'EXPLICIT';`,
  });
  for (const flags of modes) {
    build(...flags);
    assert.deepEqual(structuredClone(evaluate(read).result), ['LEFT', 'EXPLICIT', 'VALUE']);
    assert.match(read(), /LEFT|SHADOWED/);
  }
  write('barrel.js', `export * from './left'; export * from './right';
    export { explicit } from './utility';`);
  write('left.js', `import { explicit } from './barrel'; export const same = 'LEFT';
    export const value = () => explicit;`);
  write('main.js', `import { same, explicit, value } from './barrel'; import legacy from './legacy';
    globalThis.result = [same, explicit, value()];`);
  for (const flags of modes) {
    build(...flags);
    assert.deepEqual(structuredClone(evaluate(read).result), ['LEFT', 'EXPLICIT', 'EXPLICIT']);
    assert.match(read(), /SHADOWED/);
  }
});

test('unused star branches keep observable effects and their evaluation order', t => {
  const { build, read } = app(t, {
    'main.js': `import { used } from './barrel'; import legacy from './legacy';
      globalThis.result = [used, legacy];`,
    'barrel.js': `export * from './before'; export * from './one'; export * from './after';
      export { default as utility } from './utility';`,
    'before.js': `globalThis.events.push('before'); export const before = 'BEFORE';`,
    'one.js': `globalThis.events.push('one'); export const used = 42;`,
    'after.js': `globalThis.events.push('after'); export const after = 'AFTER';`,
    'utility.js': `globalThis.events.push('utility'); export default 1;`,
  });
  for (const flags of modes) {
    build(...flags);
    const ctx = evaluate(read, { events: [] });
    assert.deepEqual(structuredClone(ctx.result), [42, 1]);
    assert.deepEqual(Array.from(ctx.events), ['before', 'one', 'after', 'utility']);
  }
});

test('generated mixed barrels prune many cold branches without losing mapped live sources', t => {
  const files = {
    'main.js': `import { live, mappedRead, utility } from './barrel'; import legacy from './legacy';
      globalThis.result = [live, mappedRead(), utility, legacy];`,
  };
  const statements = [];
  for (let i = 0; i < 64; i++) {
    const name = `branch${i}`;
    statements.push(`export * from './${name}';`);
    if (i % 13 === 0) statements.push(`export { default as utility${i} } from './utility${i}';`);
    files[`${name}.js`] = i === 51
      ? `export const live = 'GENERATED_LIVE';\nexport const cold${i} = 'LIVE_FILE_COLD';\nexport function mappedRead() { return 'MAPPED_ORIGIN'; }`
      : `export const cold${i} = 'COLD_${i}_${'x'.repeat(128)}';`;
    if (i % 13 === 0) files[`utility${i}.js`] = `export default 'UTILITY_${i}';`;
  }
  statements.push(`export { default as utility } from './utility';`);
  files['barrel.js'] = statements.join('\n');
  files['utility.js'] = `export default 'GENERATED_UTILITY';`;
  const { build, read } = app(t, files);
  for (const flags of modes) {
    const result = build(...flags);
    assert.match(result.stdout, /Flow built 5 modules/);
    const script = read();
    assert.doesNotMatch(script, /COLD_\d+|LIVE_FILE_COLD|UTILITY_\d+|\.\/branch(?:[0-9]|[1-4][0-9]|50|5[2-9]|6[0-3])['"]/);
    assert.deepEqual(structuredClone(evaluate(read).result), ['GENERATED_LIVE', 'MAPPED_ORIGIN', 'GENERATED_UTILITY', 1]);
    if (flags.length) {
      const map = mapped(read);
      assert.ok(map.sources.some(source => source.endsWith('/branch51.js')));
      assert.ok(map.sources.some(source => source.endsWith('/utility.js')));
      assert.doesNotMatch(map.sourcesContent.join('\n'), /COLD_\d+|UTILITY_\d+/);
      const source = map.sources.findIndex(path => path.endsWith('/branch51.js'));
      const original = map.sourcesContent[source].split('\n');
      const position = decodeSourceMapV3(map).find(entry =>
        entry.srcIdx === source && entry.name === 'mappedRead');
      assert.ok(position);
      assert.equal(position.origLine, 2);
      assert.equal(position.origCol, original[2].indexOf('mappedRead'));
    }
  }
});

test('mapped pruning keeps ASI and live columns across adjacent multiline declarators', t => {
  const source = `globalThis.keep = {} // a call must not attach to this object
export const
  cold = 'COLD';
export const /* note */ another = 'COLD';
(() => globalThis.fired = 42)();
export const /* before */ first = 'COLD' /* after */, live = 3, /* last */ last = 'COLD';`;
  const { build, read } = app(t, {
    'main.js': `import { live } from './barrel'; import legacy from './legacy'; globalThis.result = [live, legacy];`,
    'barrel.js': `export * from './one'; export * from './two';`,
    'one.js': source,
    'two.js': `export const unused = 0;`,
  });
  build('--sourcemap');
  const ctx = evaluate(read);
  assert.equal(ctx.fired, 42);
  assert.deepEqual(structuredClone(ctx.result), [3, 1]);
  assert.doesNotMatch(read(), /COLD/);
  const map = mapped(read);
  assert.ok(decodeSourceMapV3(map).some(pos => map.sources[pos.srcIdx].endsWith('/one.js') &&
    pos.origLine === 5 && pos.origCol === source.split('\n')[5].indexOf('live')));
});

test('26 icon chunks with shared PURE factories and utility stars prune in mapped builds', t => {
  const files = {
    'main.js': `import { Icon17_3 } from './barrel'; import legacy from './legacy';
      globalThis.result = [Icon17_3, legacy];`,
    'factory.js': `export function createIcon(name, data) { return name + ':' + data; }`,
    'wrap.js': `export default 'WRAP_UTILITY';`,
    'bundle.js': `export default 'BUNDLE_UTILITY';`,
    'utils/useIconState.js': `export const useIconState = () => 'STATE_UTILITY';`,
    'utils/constants.js': `export const iconFilledClassName = 'CLASS_UTILITY';`,
  };
  const statements = [];
  for (let i = 0; i < 26; i++) {
    statements.push(`export * from './icons/chunk-${i}';`);
    const exports = [];
    for (let j = 0; j < 64; j++) {
      const name = `Icon${i}_${j}`;
      const marker = i === 17 && j === 3 ? 'LIVE_ICON' : `COLD_ICON_${i}_${j}_${'x'.repeat(128)}`;
      exports.push(`export const ${name} = ( /*#__PURE__*/createIcon('${name}', '${marker}'));`);
    }
    files[`icons/chunk-${i}.js`] = `"use client";\nimport { createIcon } from '../factory';\n${exports.join('\n')}`;
  }
  statements.push(`export { default as wrapIcon } from './wrap';
    export { default as bundleIcon } from './bundle';
    export { createIcon } from './factory';
    export * from './utils/useIconState';
    export * from './utils/constants';`);
  files['barrel.js'] = statements.join('\n');
  const { build, read } = app(t, files);
  for (const flags of modes) {
    const result = build(...flags);
    assert.match(result.stdout, /Flow built [4-9] modules/);
    assert.doesNotMatch(read(), /COLD_ICON_|WRAP_UTILITY|BUNDLE_UTILITY|STATE_UTILITY|CLASS_UTILITY/);
    assert.deepEqual(structuredClone(evaluate(read).result), ['Icon17_3:LIVE_ICON', 1]);
    if (flags.length) {
      const map = mapped(read);
      assert.ok(map.sources.some(path => path.endsWith('/icons/chunk-17.js')));
      assert.ok(!map.sources.some(path => /\/icons\/chunk-(?!17\.js)\d+\.js$/.test(path)));
      for (const [i, path] of map.sources.entries()) {
        if (!path.endsWith('/icons/chunk-17.js')) assert.doesNotMatch(map.sourcesContent[i], /COLD_ICON_/);
      }
    }
  }
});

test('PURE calls through ESM bridges retain observable CommonJS getters', t => {
  const { write, build, read } = app(t, {
    'main.js': `import { live } from './barrel'; import legacy from './legacy';
      globalThis.result = [live, legacy];`,
    'barrel.js': `export * from './icons'; export * from './other';`,
    'icons.js': `import { make } from './bridge';
      export const live = 42;
      export const dead = /*#__PURE__*/ make('OBSERVED_CJS');`,
    'other.js': `export const other = 'OTHER';`,
    'bridge.js': `export { make } from './factory';`,
  });
  for (const flags of modes) {
    write('factory.js', `Object.defineProperty(exports, 'make', {
      enumerable: true, get() { globalThis.events.push('getter'); return value => value; }
    });`);
    build(...flags);
    assert.match(read(), /OBSERVED_CJS/);
    const ctx = evaluate(read, { events: [] });
    assert.deepEqual(structuredClone(ctx.result), [42, 1]);
    assert.deepEqual(Array.from(ctx.events), ['getter']);
    write('factory.js', `export function make(value) { return value; }`);
    build(...flags);
    assert.doesNotMatch(read(), /OBSERVED_CJS/);
    assert.deepEqual(structuredClone(evaluate(read).result), [42, 1]);
  }
});

test('PURE arguments prune ESM-backed cold factories but retain observable CommonJS getters', t => {
  const { write, build, read } = app(t, {
    'main.js': `import { live } from './barrel'; globalThis.result = live();`,
    'barrel.js': `export { live } from './live'; export { cold } from './cold';`,
    'live.js': `export function live() { return 'LIVE'; }`,
    'cold.js': `import * as host from 'host'; import { Base } from './base';
      export function cold() { return [new Cold(), new Empty()]; }
      const Cold = /*#__PURE__*/ (function(Base) {
        function Cold() { this.value = 'COLD_IIFE_BODY'; }
        host.extend(Cold, Base);
        Cold.prototype.kind = function() { return host.kind; };
        return Cold;
      }(Base));
      const Empty = /*#__PURE__*/ (function() {
        function Empty() { this.value = 'COLD_NOARG'; }
        return Empty;
      }());`,
  });
  for (const flags of modes) {
    write('base.js', `export function Base() {} export const unused = 'BASE_COLD';`);
    build('--external', 'host=global:Host', ...flags);
    let lookups = 0;
    let events = [];
    const host = { kind: 'HOST', extend() { events.push('extend'); } };
    const context = { events, get Host() { lookups++; return host; } };
    evaluate(read, context);
    assert.equal(context.result, 'LIVE');
    assert.equal(lookups, 1);
    assert.deepEqual(context.events, []);
    assert.doesNotMatch(read(), /COLD_IIFE_BODY|COLD_NOARG|BASE_COLD/);
    if (flags.length) {
      const map = mapped(read);
      assert.ok(map.sources.some(path => path.endsWith('/cold.js')));
      assert.ok(!map.sources.some(path => path.endsWith('/base.js')));
    }

    write('base.js', `Object.defineProperty(exports, 'Base', {
      enumerable: true, get() { globalThis.events.push('getter'); return function Base() {}; }
    });`);
    build('--external', 'host=global:Host', ...flags);
    lookups = 0;
    events = [];
    const observed = { events, get Host() { lookups++; return host; } };
    evaluate(read, observed);
    assert.equal(observed.result, 'LIVE');
    assert.equal(lookups, 1);
    assert.deepEqual(observed.events, ['getter', 'extend']);
    assert.match(read(), /COLD_IIFE_BODY/);
    assert.doesNotMatch(read(), /COLD_NOARG/);
  }
});

test('cold PURE chunks keep shared effectful dependencies while dropping dead declarations', t => {
  const { build, read } = app(t, {
    'main.js': `import { live } from './barrel'; import legacy from './legacy';
      globalThis.result = [live, legacy];`,
    'barrel.js': `export * from './cold'; export * from './live';`,
    'cold.js': `import { make } from './factory';
      export const dead = /*#__PURE__*/ make('COLD_PURE');`,
    'live.js': `import { make } from './factory';
      export const live = /*#__PURE__*/ make('LIVE_PURE');`,
    'factory.js': `import './effect'; export function make(value) { return value; }`,
    'effect.js': `globalThis.events.push('effect'); module.exports = {};`,
  });
  for (const flags of modes) {
    const result = build(...flags);
    assert.match(result.stdout, /Flow built 7 modules/);
    assert.doesNotMatch(read(), /COLD_PURE/);
    const ctx = evaluate(read, { events: [] });
    assert.deepEqual(structuredClone(ctx.result), ['LIVE_PURE', 1]);
    assert.deepEqual(Array.from(ctx.events), ['effect']);
    if (flags.length) {
      const map = mapped(read);
      assert.ok(map.sources.some(path => path.endsWith('/cold.js')));
      assert.ok(map.sources.some(path => path.endsWith('/effect.js')));
    }
  }
});
