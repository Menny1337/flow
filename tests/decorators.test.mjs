import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const fixture = readFileSync(new URL('./fixtures/decorators.ts', import.meta.url), 'utf8');
const asiFixture = readFileSync(new URL('./fixtures/decorator-asi.ts', import.meta.url), 'utf8');
const buildFlags = [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']];

function bundle(t, files, flags = []) {
  const { dir } = makeProject(t, files);
  runBuild(dir, 'main.ts', ['--outdir', 'out', ...flags]);
  const out = join(dir, 'out');
  const script = readFileSync(join(out, 'bundle.js'), 'utf8');
  const checked = spawnSync(process.execPath, ['--check'], { input: script, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  const context = {};
  runInNewContext(script, context, { timeout: 1000 });
  return { script, result: JSON.parse(JSON.stringify(context.result)), out };
}

test('decorated optional members retain field and method decorator targets', t => {
  const source = `
    const events = [];
    function record(target, key, descriptor) { events.push([key, typeof descriptor?.value]); }
    class Model {
      @record assignedTo?;
      @record convert?(value: string) { return value.toUpperCase(); }
    }
    const model = new Model();
    globalThis.result = [events, Object.hasOwn(model, 'assignedTo'), model.convert('ok')];
  `;
  for (const flags of buildFlags) {
    const { result } = bundle(t, { 'main.ts': source }, flags);
    assert.deepEqual(result, [[['assignedTo', 'undefined'], ['convert', 'function']], true, 'OK']);
  }
});

test('legacy decorators lower public TypeScript fields, accessors and methods in mapped builds', t => {
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const { script, result, out } = bundle(t, { 'main.ts': fixture }, flags);
    assert.doesNotMatch(script, /@(field|factory|decorators)/);
    assert.deepEqual(result, {
      events: ['factory:observer', 'factory:method', 'method:read:method', 'observer:ready:field',
        'factory:outer', 'factory:replace', 'replace:class:field', 'outer:class:field'],
      fields: ['value', 'title', 'Symbol(first)'],
      other: ['Symbol(second)'],
      read: 5,
      replacement: true,
      own: false,
      ready: true,
    });
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.equal(map.version, 3);
      assert.ok(map.sources.some(source => source.endsWith('main.ts')));
      assert.equal(map.sourcesContent[0], fixture);
      assert.ok(map.mappings.length);
      if (flags.includes('--minify')) assert.ok(map.names.includes('record'));
    }
  }
});

test('legacy decorators preserve factory and application order, computed keys and parameter targets', t => {
  const source = `
    const calls = [];
    const key = Symbol('key');
    function mark(name) {
      calls.push('factory:' + name);
      return (target, key, extra) => {
        const owner = target === Box || target === Box.prototype ? 'Box' :
          target === Other || target === Other.prototype ? 'Other' : 'unknown';
        calls.push(name + ':' + owner + ':' + String(key) + ':' + (typeof extra === 'number' ? extra : typeof extra));
      };
    }
    const c = { observer: mark('observer') };
    @mark('class1')
    @mark('class2')
    class Box {
      @mark('static') static value = 1;
      @mark('field1') @mark('field2') value: string;
      @mark('method') read(@mark('param1') @mark('param2') x: number, @mark('param3') y: number) {}
      @mark('computed') [key]() {}
      constructor(@mark('ctor') x: number) {}
    }
    @c['observer']
    class Other {}
    globalThis.result = calls;
  `;
  const expected = [
    'factory:observer', 'factory:field1', 'factory:field2', 'field2:Box:value:undefined', 'field1:Box:value:undefined',
    'factory:method', 'factory:param1', 'factory:param2', 'factory:param3',
    'param3:Box:read:1', 'param2:Box:read:0', 'param1:Box:read:0', 'method:Box:read:object',
    'factory:computed', 'computed:Box:Symbol(key):object', 'factory:static', 'static:Box:value:undefined',
    'factory:class1', 'factory:class2', 'factory:ctor', 'ctor:Box:undefined:0',
    'class2:Box:undefined:undefined', 'class1:Box:undefined:undefined', 'observer:Other:undefined:undefined',
  ];
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    assert.deepEqual(bundle(t, { 'main.ts': source }, flags).result, expected);
  }
});

test('legacy decorators support default and named exports, accessor descriptors and class expressions', t => {
  const source = `
    import Value, { Named } from './value';
    const log = [];
    const mark = (target, key, desc) => { log.push([key, typeof desc]); };
    const replacement = target => class extends target {};
    const Local = @replacement class Original { @mark field:string; };
    globalThis.result = [Value.tag, Named.tag, Local !== undefined, log];
  `;
  const value = `
    const tag = target => class extends target { static tag = 'replaced'; };
    @tag export default class { static tag = 'original'; }
    @tag export class Named { static tag = 'original'; }
  `;
  for (const flags of [[], ['--minify']]) {
    assert.deepEqual(bundle(t, { 'main.ts': source, 'value.ts': value }, flags).result,
      ['replaced', 'replaced', true, [['field', 'undefined']]]);
  }
});

test('legacy decorators preserve auto-accessor initializers and declared field targets', t => {
  const source = `
    const seen = [];
    function field(target, key, descriptor) { seen.push([key, !!descriptor, !!descriptor?.get]); }
    class Box {
      @field accessor value: string = 'start';
      @field static accessor count = 1;
      @field declare absent: string;
    }
    const box = new Box();
    box.value = 'next';
    Box.count++;
    globalThis.result = [seen, box.value, Box.count, Object.hasOwn(box, 'absent')];
  `;
  for (const flags of [[], ['--minify']]) {
    assert.deepEqual(bundle(t, { 'main.ts': source }, flags).result,
      [[['value', true, true], ['absent', false, false], ['count', true, true]], 'next', 2, false]);
  }
});

test('legacy decorators preserve imported factories, computed key evaluation and the minimal public fixture', t => {
  const source = `
    import { observable, computed, action, EntityField, c } from './decorators';
    let evaluations = 0;
    const key = () => { evaluations++; return Symbol.for('computed'); };
    function field(target: any, key: string) { (target.fields ??= []).push(key); }
    class Box {
      @field public value: string;
      @field get title(): string { return this.value; }
      @observable observed: string;
      @computed get calculated() { return 1; }
      @action run() {}
      @EntityField<typeof String>({ type: String }) typed: string;
      @c["observer"] watched: string;
      @observable [key()]() {}
    }
    globalThis.result = new Box();
    globalThis.fields = Box.prototype.fields;
    globalThis.evaluations = evaluations;
  `;
  const decorators = `
    export function observable(target, key, descriptor) {
      (target.calls ??= []).push([String(key), typeof descriptor]);
    }
    export function computed(target, key, descriptor) {
      (target.calls ??= []).push([key, typeof descriptor.get]);
    }
    export function action(target, key, descriptor) {
      (target.calls ??= []).push([key, typeof descriptor.value]);
    }
    export function EntityField(options) {
      return (target, key) => { (target.calls ??= []).push([key, options.type.name]); };
    }
    export const c = { observer: observable };
  `;
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const { dir } = makeProject(t, { 'main.ts': source, 'decorators.ts': decorators });
    runBuild(dir, 'main.ts', ['--outdir', 'out', ...flags]);
    const script = readFileSync(join(dir, 'out', 'bundle.js'), 'utf8');
    const context = {};
    runInNewContext(script, context, { timeout: 1000 });
    assert.deepEqual(JSON.parse(JSON.stringify(context.fields)), ['value', 'title']);
    assert.equal(context.evaluations, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result.calls)), [
      ['observed', 'undefined'], ['calculated', 'function'], ['run', 'function'],
      ['typed', 'String'], ['watched', 'undefined'], ['Symbol(computed)', 'object'],
    ]);
  }
});

test('legacy decorators preserve paired accessors and exported namespace replacements', t => {
  const source = `
    const seen = [];
    function accessor(target, key, descriptor) {
      seen.push([key, typeof descriptor.get, typeof descriptor.set]);
      const get = descriptor.get;
      descriptor.get = function () { return get.call(this) + 1; };
      return descriptor;
    }
    class Box {
      @accessor get value() { return 1; }
      set value(value) {}
    }
    namespace N {
      export function replace(target: any) { return class extends target { static value = 'new'; }; }
      export @replace class Item { static value = 'old'; }
    }
    globalThis.result = [seen, new Box().value, N.Item.value];
  `;
  for (const flags of [[], ['--minify']]) {
    assert.deepEqual(bundle(t, { 'main.ts': source }, flags).result, [[['value', 'function', 'function']], 2, 'new']);
  }
});

test('legacy decorators preserve abstract fields and adjacent concrete members', t => {
  const source = `
    const events = [];
    function record(name, target, key, descriptor) {
      events.push(name + ':' + (target === Base.prototype ? 'prototype' : target === Base ? 'static' : 'other') +
        ':' + String(key) + ':' + typeof descriptor);
    }
    function field(target, key, descriptor) { record('field', target, key, descriptor); }
    function mark(name) {
      events.push('factory:' + name);
      return (target, key, descriptor) => { record(name, target, key, descriptor); };
    }
    const decorators = {
      get member() {
        events.push('member expression');
        return (target, key, descriptor) => { record('member', target, key, descriptor); };
      },
    };
    @mark('class')
    abstract class Base {
      @field
      abstract value: string;
      @mark('outer') @mark('inner')
      abstract readonly title: string;
      @decorators.member
      protected abstract optional?: string;
      @mark('concrete')
      concrete = 1;
      @mark('accessor')
      get label(): string { return 'label'; }
      @mark('method')
      method() { return 2; }
      @mark('static')
      static ready = true;
    }
    const base = new Base();
    globalThis.result = {
      events,
      own: [Object.hasOwn(base, 'value'), Object.hasOwn(base, 'title'), Object.hasOwn(base, 'optional'), Object.hasOwn(base, 'concrete')],
      values: [base.concrete, base.label, base.method(), Base.ready],
    };
  `;
  const expected = {
    events: [
      'field:prototype:value:undefined',
      'factory:outer', 'factory:inner', 'inner:prototype:title:undefined', 'outer:prototype:title:undefined',
      'member expression', 'member:prototype:optional:undefined',
      'factory:concrete', 'concrete:prototype:concrete:undefined',
      'factory:accessor', 'accessor:prototype:label:object',
      'factory:method', 'method:prototype:method:object',
      'factory:static', 'static:static:ready:undefined',
      'factory:class', 'class:static:undefined:undefined',
    ],
    own: [false, false, false, true],
    values: [1, 'label', 2, true],
  };
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const { script, result, out } = bundle(t, { 'main.ts': source }, flags);
    assert.deepEqual(result, expected);
    assert.doesNotMatch(script, /@(field|mark|decorators)|\babstract\b/);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.equal(map.version, 3);
      assert.ok(map.sources.some(path => path.endsWith('main.ts')));
      assert.equal(map.sourcesContent[0], source);
      assert.ok(map.mappings.length);
    }
  }
});

test('legacy decorators keep abstract field boundaries and evaluate erased computed keys once', t => {
  const source = `
    const events = [];
    function field(target, key, descriptor) { events.push('field:' + String(key) + ':' + typeof descriptor); }
    function mark(name) {
      events.push('factory:' + name);
      return (target, key, descriptor) => { events.push(name + ':' + String(key) + ':' + typeof descriptor); };
    }
    function key() { events.push('key'); return Symbol.for('computed'); }
    abstract class Base {
      @field abstract value: string
      @field concrete = 1
      @field abstract [key()]: string
      @mark('after') next = 2
      @field abstract tail: string
      @mark('method') method() { return 3; }
      @field following = 4
      abstract erased: string
      @field last = 5;
    }
    const base = new Base();
    globalThis.result = {
      events,
      own: [Object.hasOwn(base, 'value'), Object.hasOwn(base, 'tail'), Object.hasOwn(base, 'erased'), Object.hasOwn(base, 'last')],
      values: [base.concrete, base.next, base.method(), base.following, base.last],
    };
  `;
  const expected = {
    events: [
      'field:value:undefined', 'field:concrete:undefined', 'key', 'field:Symbol(computed):undefined',
      'factory:after', 'after:next:undefined', 'field:tail:undefined', 'factory:method', 'method:method:object',
      'field:following:undefined', 'field:last:undefined',
    ],
    own: [false, false, false, true],
    values: [1, 2, 3, 4, 5],
  };
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const { script, result } = bundle(t, { 'main.ts': source }, flags);
    assert.deepEqual(result, expected);
    assert.doesNotMatch(script, /@(field|mark)|\babstract\b/);
  }
});

test('legacy decorator callbacks preserve ASI between consecutive optional-chained statements', t => {
  for (const flags of buildFlags) {
    const { script, result, out } = bundle(t, { 'main.ts': asiFixture }, flags);
    assert.doesNotMatch(script, /@field/);
    assert.deepEqual(result, {
      calls: ['factory:items', 'apply:items:true'],
      first: true,
      second: true,
      third: true,
      data: { TenantId: 'tenant', Items: { Users: [{ TenantId: 'tenant' }], Machines: [{ TenantId: 'tenant' }] } },
      untouched: { Items: { Users: [{ TenantId: 'keep' }], Machines: [{ TenantId: 'keep' }] } },
      mappedMarker: 'after',
    });
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      assert.equal(map.sourcesContent[0], asiFixture);
      const mappings = decodeSourceMapV3(map);
      const lines = asiFixture.split('\n');
      const line = lines.findIndex(text => text.includes('mappedMarker'));
      const col = lines[line].indexOf('mappedMarker');
      assert.ok(mappings.some(mapping => mapping.srcIdx === 0 && mapping.origLine === line &&
        mapping.origCol === col), `missing mappedMarker: ${JSON.stringify(mappings.filter(mapping => mapping.srcIdx === 0))}`);
    }
  }
});

test('legacy decorator callbacks preserve explicit semicolon controls and nested statement boundaries', t => {
  const explicit = asiFixture.replaceAll('data.TenantId)\n', 'data.TenantId);\n');
  assert.notEqual(explicit, asiFixture);
  const nested = `
    const calls = [];
    function touch() { calls.push('touch'); }
    function field(options) {
      calls.push('factory:' + options.name);
      return (target, key) => {
        calls.push(key + ':' + (target === Model.prototype));
        target[key] = options.parse;
      };
    }
    class Model {
      @field({ name: 'first', parse: value => {
        touch()
        {
          calls.push('block')
        }
        const events = []
        const Type = class Named
        {
          method() { return 'class'; }
        }
        events.push(new Type().method())
        if (value)
        {
          value?.items?.forEach(item => {
            if (item.ok) {
              events.push(item.id)
              events.push(item.id + '!')
            }
          })
          events.push
            ('continued')
          events.push('before') /*
          */ events.push('after')
          value
            ?.more?.forEach(item => events.push(item.id))
        }
        return events
      } })
      first
      @field({ name: 'second', parse: value => {
        let count = 0
        count
        ++count
        value?.forEach(item => { if (item) { count++ } })
        calls.push('count:' + count)
        return
          count
      } })
      second
    }
    globalThis.result = [
      calls,
      Model.prototype.first({ items: [{ ok: true, id: 'a' }, { ok: false }], more: [{ id: 'b' }] }),
      Model.prototype.second([true, false]),
    ];
  `;
  for (const flags of buildFlags) {
    const control = bundle(t, { 'main.ts': explicit }, flags);
    assert.deepEqual(control.result.calls, ['factory:items', 'apply:items:true']);
    assert.deepEqual(control.result.data.Items, { Users: [{ TenantId: 'tenant' }], Machines: [{ TenantId: 'tenant' }] });
    assert.deepEqual(bundle(t, { 'main.ts': nested }, flags).result,
      [['factory:first', 'first:true', 'factory:second', 'second:true', 'touch', 'block', 'count:2'],
        ['class', 'a', 'a!', 'continued', 'before', 'after', 'b'], null]);
  }
});
