import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

const fixture = readFileSync(new URL('./fixtures/decorators.ts', import.meta.url), 'utf8');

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
