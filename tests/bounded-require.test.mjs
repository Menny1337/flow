import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

function execute(out, chunks = false) {
  const context = createContext({});
  if (chunks) {
    context.__veinLoadChunk = file => runInContext(readFileSync(join(out, file), 'utf8'), context);
  }
  runInContext(readFileSync(join(out, 'bundle.js'), 'utf8'), context, { timeout: 3000 });
  return context;
}

test('conditional literal require branches are bundled and evaluated only when selected', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      const pick = flag => require(flag ? './one.json' : './two.json');
      globalThis.pick = pick;
      globalThis.nested = (first, second) =>
        require(first ? (second ? './one.json' : './two.json') : './three.json',);
      globalThis.same = flag => require(flag ? './one.json' : './one.json');
      globalThis.helper = () => require('./helper.js');
    `,
    'one.json': '{"id":"one"}',
    'two.json': '{"id":"two"}',
    'three.json': '{"id":"three"}',
    'helper.js': 'module.exports = "helper";',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.pick(true).id, 'one');
    assert.equal(ctx.pick(false).id, 'two');
    assert.equal(ctx.nested(true, false).id, 'two');
    assert.equal(ctx.nested(false, true).id, 'three');
    assert.equal(ctx.same(true), ctx.same(false));
    assert.equal(ctx.helper(), 'helper');
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.ok(map.sources.some(name => name.endsWith('main.js')));
      assert.ok(map.sources.some(name => name.endsWith('helper.js')));
      assert.ok(map.mappings.length);
    }
  }
});

test('bounded require supports one directory segment in templates and concatenations', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      'globalThis.load = name => require(`./${name}/data.json`);',
      "globalThis.concat = name => require('./' + name + '/data.json');",
      'globalThis.nested = name => require(`./features/${name}/nested/data.json`);',
      'globalThis.pkg = name => require(`@demo/features/${name}/data.json`);',
      'globalThis.member = name => require(`./${name.value}/data.json`);',
    ].join('\n'),
    'one/data.json': '{"id":"one"}',
    'two/data.json': '{"id":"two"}',
    'empty/other.json': 'not json',
    'one/deeper/data.json': 'not json',
    'features/red/nested/data.json': '{"id":"red"}',
    'features/blue/nested/data.json': '{"id":"blue"}',
    'features/empty/other.json': 'not json',
    'node_modules/@demo/features/package.json': '{"name":"@demo/features"}',
    'node_modules/@demo/features/en/data.json': '{"id":"en"}',
    'node_modules/@demo/features/fr/data.json': '{"id":"fr"}',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.load('one').id, 'one');
    assert.equal(ctx.load('two').id, 'two');
    assert.equal(ctx.concat('one'), ctx.load('one'));
    assert.equal(ctx.nested('red').id, 'red');
    assert.equal(ctx.nested('blue').id, 'blue');
    assert.equal(ctx.pkg('en').id, 'en');
    assert.equal(ctx.pkg('fr').id, 'fr');
    assert.equal(ctx.member({ value: 'two' }), ctx.load('two'));
    for (const name of ['missing', 'empty', 'one/deeper', 'one/../two', '../outside', '']) {
      assert.throws(() => ctx.load(name), /Unlinked dependency/);
    }
    assert.throws(() => ctx.nested('empty'), /Unlinked dependency/);
    assert.throws(() => ctx.pkg('missing'), /Unlinked dependency/);
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
  }
});

test('empty bounded require globs compile and report missing keys synchronously', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      'globalThis.load = id => require(`./empty/${id}.json`);',
      'globalThis.directory = id => require(`./empty/${id}/data.json`);',
      'globalThis.pkg = id => require(`@demo/empty/${id}.json`);',
      'globalThis.nonmatching = (name, suffix) => require(`./nonmatching/${name}-${suffix}.json`);',
      'globalThis.optional = (v2, id) => require(`./empty/${v2 ? "v2/" : ""}${id}.json`);',
    ].join('\n'),
    'entry.js': [
      "const id = 'missing';",
      'globalThis.result = require(`./empty/${id}.json`);',
    ].join('\n'),
    'empty/.gitkeep': '',
    'nonmatching/oneXempty.json': 'not json',
    'node_modules/@demo/empty/package.json': '{"name":"@demo/empty"}',
    'node_modules/@demo/empty/.gitkeep': '',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.throws(() => ctx.load('missing'), { message: 'Unlinked dependency: ./empty/missing.json' });
    assert.throws(() => ctx.load('nested/missing'), { message: 'Unlinked dependency: ./empty/nested/missing.json' });
    assert.throws(() => ctx.directory('missing'), { message: 'Unlinked dependency: ./empty/missing/data.json' });
    assert.throws(() => ctx.pkg('missing'), { message: 'Unlinked dependency: @demo/empty/missing.json' });
    assert.throws(() => ctx.nonmatching('one', 'empty'), { message: 'Unlinked dependency: ./nonmatching/one-empty.json' });
    assert.throws(() => ctx.optional(true, 'missing'), { message: 'Unlinked dependency: ./empty/v2/missing.json' });
    assert.throws(() => ctx.optional(false, 'missing'), { message: 'Unlinked dependency: ./empty/missing.json' });
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.ok(map.sources.some(name => name.endsWith('main.js')));
      assert.ok(map.mappings.length);
    }

    const top = join(dir, 'top-' + (flags.join('-') || 'default'));
    runBuild(dir, 'entry.js', ['--outdir', top, ...flags]);
    assert.throws(() => execute(top), { message: 'Unlinked dependency: ./empty/missing.json' });
  }
});

test('bounded require scans multiple filename expressions with fixed fragments and package paths', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      "import staticValue from './separated/one-empty.json';",
      "const name = 'one', suffix = '-empty';",
      'globalThis.result = require(`./data/${name}${suffix}.json`);',
      'globalThis.static = staticValue;',
      "globalThis.helper = require('./helper.js');",
      'globalThis.load = (name, suffix) => require(`./data/${name}${suffix}.json`);',
      "globalThis.choice = (flag, name, suffix) => require(flag ? './helper.js' : `./data/${name}${suffix}.json`);",
      'globalThis.separated = (name, suffix) => require(`./separated/${name}-${suffix}.json`);',
      'globalThis.third = (a, b, c) => require(`./three/${a}-${b}-${c}.json`);',
      "globalThis.concat = (name, suffix) => require('./concat/' + name + '-' + suffix + '.json');",
      "globalThis.adjacentConcat = (name, suffix) => require('./data/' + name + suffix + '.json');",
      'globalThis.member = (name, suffix) => require(`./data/${name.value}${suffix.value}.json`);',
      'globalThis.pkg = (name, suffix) => require(`@demo/features/${name}${suffix}.json`);',
      'globalThis.pkgSub = (name, suffix) => require(`@demo/features/locales/${name}-${suffix}.json`);',
    ].join('\n'),
    'data/one-empty.json': '{"value":42}',
    'data/two.json': '{"value":2}',
    'data/nested/invalid.json': 'not json',
    'helper.js': 'module.exports = 7;',
    'separated/one-empty.json': '{"value":10}',
    'separated/oneXempty.json': 'not json',
    'three/one-two-three.json': '{"value":3}',
    'three/one-twoXthree.json': 'not json',
    'concat/one-empty.json': '{"value":20}',
    'concat/oneXempty.json': 'not json',
    'node_modules/@demo/features/package.json': '{"name":"@demo/features"}',
    'node_modules/@demo/features/en-us.json': '{"value":"en-us"}',
    'node_modules/@demo/features/locales/fr-ca.json': '{"value":"fr-ca"}',
    'node_modules/@demo/features/locales/frXca.json': 'not json',
    'node_modules/@demo/features/nested/invalid.json': 'not json',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.result.value, 42);
    assert.equal(ctx.load('one', '-empty'), ctx.result);
    assert.equal(ctx.static, ctx.separated('one', 'empty'));
    assert.equal(ctx.helper, 7);
    assert.equal(ctx.choice(true, 'one', '-empty'), 7);
    assert.equal(ctx.choice(false, 'one', '-empty'), ctx.result);
    assert.equal(ctx.load('two', '').value, 2);
    assert.equal(ctx.separated('one', 'empty').value, 10);
    assert.equal(ctx.third('one', 'two', 'three').value, 3);
    assert.equal(ctx.concat('one', 'empty').value, 20);
    assert.equal(ctx.adjacentConcat('one', '-empty'), ctx.result);
    assert.equal(ctx.member({ value: 'one' }, { value: '-empty' }), ctx.result);
    assert.equal(ctx.pkg('en', '-us').value, 'en-us');
    assert.equal(ctx.pkgSub('fr', 'ca').value, 'fr-ca');
    assert.throws(() => ctx.load('missing', ''), { message: 'Unlinked dependency: ./data/missing.json' });
    assert.throws(() => ctx.separated('one', 'missing'), { message: 'Unlinked dependency: ./separated/one-missing.json' });
    assert.throws(() => ctx.pkg('missing', '-us'), { message: 'Unlinked dependency: @demo/features/missing-us.json' });
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.ok(map.sources.some(name => name.endsWith('main.js')));
      assert.ok(map.sources.some(name => name.endsWith('helper.js')));
      assert.ok(map.mappings.length);
    }
  }
});

test('bounded require supports a variable top directory and an optional fixed directory', t => {
  const files = {};
  for (const name of [
    'main.js', 'outbreak/item.json', 'outbreak/v2/item.json', 'outbreak/v2/fixed-one-tail.json',
    'outbreak/fixed-one-tail.json', 'other/v2/item.json', 'outbreak/v3/item.json', 'outbreak/v2/nested/item.json',
  ]) {
    files[name] = readFileSync(new URL(`./fixtures/require-multi-directory/${name}`, import.meta.url), 'utf8');
  }
  const { dir } = makeProject(t, files);
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.result.value, 42);
    assert.equal(ctx.load('outbreak', true), ctx.result);
    assert.equal(ctx.load('outbreak', false).value, 7);
    assert.equal(ctx.load('other', true).value, 99);
    assert.throws(() => ctx.load('other', false), { message: 'Unlinked dependency: ./other/item.json' });
    assert.throws(() => ctx.missing(), { message: 'Unlinked dependency: ./missing/v2/item.json' });
    assert.equal(ctx.fixed('outbreak', true, 'one', 'tail').value, 12);
    assert.equal(ctx.fixed('outbreak', false, 'one', 'tail').value, 13);
    for (const [args, key] of [
      [['missing', true], './missing/v2/item.json'],
      [['outbreak', true, 'missing'], './outbreak/v2/missing.json'],
      [['outbreak', true, 'item', '-missing'], './outbreak/v2/item-missing.json'],
      [['outbreak', true, 'nested/item'], './outbreak/v2/nested/item.json'],
      [['outbreak/../other', true], './outbreak/../other/v2/item.json'],
    ]) {
      assert.throws(() => ctx.load(...args), { message: `Unlinked dependency: ${key}` });
    }
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      const source = map.sources.findIndex(name => name.endsWith('main.js'));
      assert.notEqual(source, -1);
      assert.match(map.sourcesContent[source], /globalThis\.result/);
      assert.ok(map.mappings.length);
    }
  }
});

test('optional require directories preserve fixed filenames, suffixes and package paths', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      "import staticValue from './outbreak/v2/item.json';",
      'globalThis.static = staticValue;',
      'globalThis.optional = (v2, id, suffix) => require(`./data/${v2 ? "v2/" : ""}${id}-${suffix}.json`);',
      "globalThis.concat = (v2, id, suffix) => require('./data/' + (v2 ? 'v2/' : '') + id + '-' + suffix + '.json');",
      'globalThis.fixed = (dir, v2) => require(`./${dir}/${v2 ? "v2/" : ""}fixed/data.json`);',
      'globalThis.choice = (dir, v2) => require(`./${dir}/${v2 ? "v2/" : "v1/"}fixed/data.json`);',
      'globalThis.leading = (dir, v2, id) => require(`./${dir}${v2 ? "/v2/" : "/"}${id}.json`);',
      'globalThis.pkg = (dir, v2, id) => require(`@demo/features/${dir}/${v2 ? "v2/" : ""}${id}.json`);',
    ].join('\n'),
    'data/item-tail.json': '{"value":1}',
    'data/v2/item-tail.json': '{"value":2}',
    'data/v2/itemXtail.json': '{"value":-1}',
    'outbreak/fixed/data.json': '{"value":3}',
    'outbreak/v2/fixed/data.json': '{"value":4}',
    'outbreak/v1/fixed/data.json': '{"value":5}',
    'outbreak/item.json': '{"value":6}',
    'outbreak/v2/item.json': '{"value":7}',
    'node_modules/@demo/features/package.json': '{"name":"@demo/features"}',
    'node_modules/@demo/features/outbreak/item.json': '{"value":8}',
    'node_modules/@demo/features/outbreak/v2/item.json': '{"value":9}',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.optional(true, 'item', 'tail').value, 2);
    assert.equal(ctx.optional(false, 'item', 'tail').value, 1);
    assert.equal(ctx.concat(true, 'item', 'tail'), ctx.optional(true, 'item', 'tail'));
    assert.equal(ctx.concat(false, 'item', 'tail'), ctx.optional(false, 'item', 'tail'));
    assert.equal(ctx.fixed('outbreak', true).value, 4);
    assert.equal(ctx.fixed('outbreak', false).value, 3);
    assert.equal(ctx.choice('outbreak', true).value, 4);
    assert.equal(ctx.choice('outbreak', false).value, 5);
    assert.equal(ctx.leading('outbreak', true, 'item').value, 7);
    assert.equal(ctx.leading('outbreak', true, 'item'), ctx.static);
    assert.equal(ctx.leading('outbreak', false, 'item').value, 6);
    assert.equal(ctx.pkg('outbreak', true, 'item').value, 9);
    assert.equal(ctx.pkg('outbreak', false, 'item').value, 8);
    assert.throws(() => ctx.optional(true, 'item', 'missing'), { message: 'Unlinked dependency: ./data/v2/item-missing.json' });
    assert.throws(() => ctx.fixed('missing', true), { message: 'Unlinked dependency: ./missing/v2/fixed/data.json' });
    assert.throws(() => ctx.pkg('outbreak', true, 'missing'), { message: 'Unlinked dependency: @demo/features/outbreak/v2/missing.json' });
  }
});

test('bounded require paths can select root and nested JSON from stable values', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      "const kind = 'nested', path = kind ? 'nested/' + kind + '.json' : 'all.json';",
      'globalThis.result = require(`./data/${path}`);',
      "globalThis.pick = kind => { const path = kind ? `nested/${kind}.json` : 'all.json'; return require(`./data/${path}`); };",
      "globalThis.concat = kind => { const path = kind ? 'nested/' + kind + '.json' : 'all.json'; return require('./data/' + path); };",
      "globalThis.fixed = () => { const path = 'nested/fixed.json'; return require(`./data/${path}`); };",
      "globalThis.alias = () => { const target = 'nested/fixed.json', path = target; return require(`./data/${path}`); };",
      'globalThis.direct = path => require(`./data/${path}.json`);',
      "globalThis.directConcat = path => require('./data/' + path + '.json');",
      "globalThis.inline = kind => require(`./data/${kind ? `nested/${kind}.json` : 'all.json'}`);",
      "globalThis.pkg = kind => { const path = kind ? `nested/${kind}.json` : 'all.json'; return require(`@demo/data/${path}`); };",
      "globalThis.nestedTemplate = () => { const path = 'nested/fixed.json'; return `${require(`./data/${path}`).value}`; };",
      "globalThis.empty = () => { const path = 'nested/missing.json'; return require(`./empty/${path}`); };",
    ].join('\n'),
    'data/all.json': '{"value":7}',
    'data/nested/nested.json': '{"value":42}',
    'data/nested/fixed.json': '{"value":8}',
    'data/nested/deeper/value.json': '{"value":9}',
    'data/nested/invalid.js': 'not JavaScript',
    'empty/.gitkeep': '',
    'outside/invalid.json': 'not JSON',
    'node_modules/@demo/data/package.json': '{"name":"@demo/data"}',
    'node_modules/@demo/data/all.json': '{"value":10}',
    'node_modules/@demo/data/nested/nested.json': '{"value":11}',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.result.value, 42);
    assert.equal(ctx.pick('nested'), ctx.result);
    assert.equal(ctx.pick('').value, 7);
    assert.equal(ctx.concat('nested'), ctx.result);
    assert.equal(ctx.concat('').value, 7);
    assert.equal(ctx.fixed().value, 8);
    assert.equal(ctx.alias(), ctx.fixed());
    assert.equal(ctx.direct('all').value, 7);
    assert.equal(ctx.direct('nested/nested'), ctx.result);
    assert.equal(ctx.direct('nested/deeper/value').value, 9);
    assert.equal(ctx.directConcat('nested/deeper/value'), ctx.direct('nested/deeper/value'));
    assert.equal(ctx.inline('nested'), ctx.result);
    assert.equal(ctx.inline('').value, 7);
    assert.equal(ctx.pkg('nested').value, 11);
    assert.equal(ctx.pkg('').value, 10);
    assert.equal(ctx.nestedTemplate(), '8');
    for (const [call, key] of [
      [() => ctx.pick('missing'), './data/nested/missing.json'],
      [() => ctx.concat('missing'), './data/nested/missing.json'],
      [() => ctx.direct('nested/missing'), './data/nested/missing.json'],
      [() => ctx.direct('nested/../all'), './data/nested/../all.json'],
      [() => ctx.direct('../outside/invalid'), './data/../outside/invalid.json'],
      [() => ctx.pkg('missing'), '@demo/data/nested/missing.json'],
      [() => ctx.empty(), './empty/nested/missing.json'],
    ]) {
      assert.throws(call, { message: 'Unlinked dependency: ' + key });
    }
    assert.deepEqual(readdirSync(out).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.ok(map.sources.some(name => name.endsWith('main.js')));
      assert.ok(map.mappings.length);
    }
  }
});

test('lexical require parameters and declarations never bundle their calls', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      "function bundled(require) { return require('./utils'); }",
      'globalThis.result = bundled(id => id);',
      "globalThis.arrow = (require => require('./arrow'))(id => id);",
      "globalThis.object = ({ require(id) { return id; } }).require('./object');",
      "function hoisted() { return require('./hoisted'); function require(id) { return id; } }",
      'globalThis.hoisted = hoisted();',
      "function local() { const require = id => id; return require('./local'); }",
      'globalThis.local = local();',
      "function variable() { var require = id => id; return require('./variable'); }",
      'globalThis.variable = variable();',
      "function template(require) { return `${require('./template')}`; }",
      'globalThis.template = template(id => id);',
      "const named = function require(id) { return id; }; globalThis.named = named('./named');",
      "globalThis.free = require('./real.json');",
    ].join('\n'),
    'real.json': '{"id":"real"}',
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.result, './utils');
    assert.equal(ctx.arrow, './arrow');
    assert.equal(ctx.object, './object');
    assert.equal(ctx.hoisted, './hoisted');
    assert.equal(ctx.local, './local');
    assert.equal(ctx.variable, './variable');
    assert.equal(ctx.template, './template');
    assert.equal(ctx.named, './named');
    assert.equal(ctx.free.id, 'real');
  }
});

test('hoisted generators shadow the factory and default imports before their declarations', t => {
  const { dir } = makeProject(t, {
    'dep.cjs': 'module.exports = 42;',
    'main.js': `
      import value from './dep.cjs';
      function local() {
        return [value().next().value, require('./missing').next().value];
        function* value() { yield 12; }
        function* require(id) { yield id; }
      }
      globalThis.result = [value, ...local()];`,
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', flags);
    assert.deepEqual([...execute(join(dir, 'dist')).result], [42, 12, './missing']);
  }
});

test('template probes distinguish local and free require at different module offsets', t => {
  const { dir } = makeProject(t, {
    'main.js': [
      'export const label = `label:${1}`;',
      'function local(require) { return `${require("./absent")}:${require("./also-absent")}`; }',
      'globalThis.values = [label, local(id => id), `${require("./real")}`];',
    ].join('\n'),
    'real.js': 'module.exports = 42;',
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    assert.deepEqual([...execute(out).values], ['label:1', './absent:./also-absent', '42']);
  }
});

test('a top-level require binding shadows the factory without affecting other modules', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      const require = id => id;
      globalThis.value = require('./absent');
      globalThis.template = \`\${require('./template')}\`;
    `,
    'esm.js': `
      import './setup.js';
      const require = id => id;
      globalThis.value = require('./absent');
    `,
    'setup.js': 'globalThis.setup = true;',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.value, './absent');
    assert.equal(ctx.template, './template');
    runBuild(dir, 'esm.js', ['--outdir', out, ...flags]);
    const esm = execute(out);
    assert.equal(esm.value, './absent');
    assert.equal(esm.setup, true);
  }
});

test('a top-level require function preserves its name and hoisted binding', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      globalThis.value = require('./absent');
      globalThis.name = require.name;
      function require(id) { return id; }
    `,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.value, './absent');
    assert.equal(typeof ctx.name, 'string');
    if (!flags.includes('--minify')) assert.equal(ctx.name, 'require');
  }
});

test('generated browserify factories and ESM import aliases keep their own require bindings', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { require } from './loader.js';
      const modules = {
        1: [function (require, module, exports) {
          module.exports = require('./utils');
        }],
      };
      const mod = { exports: {} };
      modules[1][0](id => id, mod, mod.exports);
      globalThis.bundled = mod.exports;
      globalThis.local = require('./local');
    `,
    'loader.js': 'export const require = id => `import:${id}`;',
    'browserify.js': `
      const factories = {
        1: [function (require, module, exports) {
          module.exports = require('./utils');
        }, { './utils': 2 }],
        2: [function (require, module, exports) {
          module.exports = require('./nested');
        }],
      };
      const cache = {};
      function load(id) {
        if (cache[id]) return cache[id];
        const module = cache[id] = { exports: {} };
        factories[id][0](name => name, module, module.exports);
        return module.exports;
      }
      globalThis.browserify = load(1);
    `,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const ctx = execute(out);
    assert.equal(ctx.local, 'import:./local');
    assert.equal(ctx.bundled, './utils');
    runBuild(dir, 'browserify.js', ['--outdir', out, ...flags]);
    assert.equal(execute(out).browserify, './utils');
  }
});

test('generated imports use the factory while JSX keeps a shadowed require local', async t => {
  const { dir } = makeProject(t, {
    'main.jsx': `
      function render(require) {
        const view = <div />;
        return [require('./local'), view];
      }
      globalThis.render = () => render(id => id === 'react/jsx-runtime'
        ? { jsx: type => 'local:' + type } : id);
      globalThis.lazy = require => [require('./local'), import('./lazy.js')];
    `,
    'lazy.js': 'export default 42;',
    'node_modules/react/package.json': '{"name":"react","exports":{"./jsx-runtime":"./jsx-runtime.js"}}',
    'node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.jsx', ['--outdir', out, ...flags]);
    const ctx = execute(out, true);
    assert.equal(ctx.render()[0], './local');
    assert.equal(ctx.render()[1], 'local:div');
    const local = ctx.lazy(id => id);
    assert.equal(local[0], './local');
    assert.equal((await local[1]).default, 42);
  }
});

test('truly dynamic or unbounded require arguments still fail', t => {
  const { dir } = makeProject(t, {
    'one.json': '{}',
    'two.json': '{}',
    'empty/other.json': '{}',
  });
  for (const arg of [
    'name',
    '`./${name}`',
    '`./${dir}/${name}.json`',
    '`./${dir}/${name}${suffix}.json`',
    '`./data/${name}.${suffix}`',
    '`./data/${name}/${suffix}.json`',
    '`./data/${name}`',
    "'./' + name",
    "'./data/' + name + '/' + suffix + '.json'",
    "flag ? './one.json' : name",
    "flag ? './one.json' : './' + name",
    '`./${name}/../data.json`',
    '`./${dataType}/${v2 ? "v2/" : dir}${id}.json`',
    '`./${dataType}/${v2 ? "v2/" : ""}${id}/${suffix}.json`',
    '`./${dataType}/${v2 ? "../" : ""}${id}.json`',
  ]) {
    writeFileSync(join(dir, 'main.js'), `require(${arg});`);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.match(result.stderr, /require\(\) needs a string literal/, arg);
  }
  for (const source of [
    "const path = flag ? 'nested/file.json' : 'all.js'; require(`./data/${path}`);",
    "let path = 'all.json'; path = name; require(`./data/${path}`);",
    "let path = 'all.json'; [path] = names; require(`./data/${path}`);",
    "let path = 'all.json'; ({key: path} = obj); require(`./data/${path}`);",
    "let path = 'all.json'; for (path of names) {} require(`./data/${path}`);",
    "let path = 'all.json'; (path) = name; require(`./data/${path}`);",
    "let path = 'all.json'; `${[path] = names}`; require(`./data/${path}`);",
    "const path = other || id + '.json'; require(`./data/${path}`);",
    "const path = +'.json'; require(`./data/${path}`);",
    "const path = () => flag ? 'a.json' : 'b.json'; require(`./data/${path}`);",
    "const path = 'all.json'; function f(path) { return require(`./data/${path}`); }",
  ]) {
    writeFileSync(join(dir, 'main.js'), source);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.match(result.stderr, /require\(\) needs a string literal/, source);
  }
  writeFileSync(join(dir, 'main.js'), 'globalThis.load = name => require(`./empty/${name}/data.json`);');
  runBuild(dir, 'main.js');
  assert.throws(() => execute(join(dir, 'dist')).load('missing'), /Unlinked dependency/);
  writeFileSync(join(dir, 'main.js'), 'globalThis.load = name => import(`./empty/${name}.missing`);');
  const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
  assert.match(result.stderr, /No files match import\(\) pattern/);
  writeFileSync(join(dir, 'main.js'), "require(flag ? './one.json' : './missing.json');");
  const missing = runBuild(dir, 'main.js', [], { expectSuccess: false });
  assert.match(missing.stderr, /Cannot resolve '\.\/missing\.json'/);
});

test('dev tracks directory require membership and updates mapped bundles', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': [
      'globalThis.load = name => require(`./${name}/data.json`);',
      "globalThis.pick = flag => require(flag ? './one/data.json' : './two/data.json');",
      "globalThis.shadow = (require => require('./missing'))(id => id);",
      'globalThis.file = (name, suffix) => require(`./files/${name}-${suffix}.json`);',
      'globalThis.optional = (dir, v2, id) => require(`./${dir}/${v2 ? "v2/" : ""}${id}.json`);',
      'globalThis.recursive = path => require(`./recursive/${path}.json`);',
    ].join('\n'),
    'one/data.json': '{"id":"one"}',
    'one/v2/item.json': '{"id":"item"}',
    'two/data.json': '{"id":"two"}',
    'files/.gitkeep': '',
    'recursive/.gitkeep': '',
  });
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  const initial = execute(dev.out);
  assert.equal(initial.load('one').id, 'one');
  assert.equal(initial.pick(false).id, 'two');
  assert.equal(initial.shadow, './missing');
  assert.equal(initial.optional('one', true, 'item').id, 'item');
  assert.throws(() => initial.optional('two', true, 'data'), { message: 'Unlinked dependency: ./two/v2/data.json' });
  assert.throws(() => initial.load('three'), /Unlinked dependency/);
  assert.throws(() => initial.file('one', 'two'), /Unlinked dependency/);
  assert.throws(() => initial.recursive('nested/value'), /Unlinked dependency/);
  assert.ok(readFileSync(join(dev.out, 'bundle.js.map'), 'utf8').includes('main.js'));

  mkdirSync(join(dir, 'three'));
  writeFileSync(join(dir, 'three/data.json'), '{"id":"three"}');
  assert.equal((await sse.nextEvent()).error, null);
  const updated = execute(dev.out);
  assert.equal(updated.load('three').id, 'three');
  assert.throws(() => updated.pick(true) && updated.load('missing'), /Unlinked dependency/);

  rmSync(join(dir, 'three/data.json'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.throws(() => execute(dev.out).load('three'), /Unlinked dependency/);

  writeFileSync(join(dir, 'files/one-two.json'), '{"id":"one-two"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(execute(dev.out).file('one', 'two').id, 'one-two');

  rmSync(join(dir, 'files/one-two.json'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.throws(() => execute(dev.out).file('one', 'two'), /Unlinked dependency/);

  writeFileSync(join(dir, 'one/v2/new.json'), '{"id":"new"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(execute(dev.out).optional('one', true, 'new').id, 'new');

  rmSync(join(dir, 'one/v2/new.json'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.throws(() => execute(dev.out).optional('one', true, 'new'), { message: 'Unlinked dependency: ./one/v2/new.json' });

  mkdirSync(join(dir, 'recursive/nested'), { recursive: true });
  writeFileSync(join(dir, 'recursive/nested/value.json'), '{"id":"nested"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(execute(dev.out).recursive('nested/value').id, 'nested');
  rmSync(join(dir, 'recursive/nested/value.json'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.throws(() => execute(dev.out).recursive('nested/value'), /Unlinked dependency/);
});
