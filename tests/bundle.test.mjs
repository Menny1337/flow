import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { makeProject } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'build', 'flow');

// Keep fixtures inside the repository so bare imports see the pinned dependencies.
function project(t, files) {
  const base = join(root, '.flow');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'integration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return (entry, ...options) => {
    const out = join(dir, options.includes('--minify') ? 'prod' : 'dev');
    rmSync(out, { recursive: true, force: true });
    const result = spawnSync(cli, ['build', join(dir, entry), '--outdir', out, ...options], {
      encoding: 'utf8', timeout: 30_000, env: { PATH: '' },
    });
    if (result.error) throw result.error;
    return { ...result, out };
  };
}

function output(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const read = name => readFileSync(join(result.out, name), 'utf8');
  const html = read('index.html');
  assert.match(html, /<script[^>]*src="(?:\.\/)?bundle\.js"/);
  assert.match(html, /id="root"/);
  return { html, script: read('bundle.js'), read };
}

test('JSX is detected in .js entries and imports with or without the loader flag', t => {
  const build = project(t, {
    'main.js': `import { label } from './label.js'; globalThis.view = <div>{label}</div>;`,
    'label.js': `export const label = <span>{1 < 2 ? 'yes' : 'no'}</span>;`,
  });
  for (const loader of [[], ['--loader:.js=jsx']]) {
    for (const flags of [[], ['--minify']]) {
      const { script } = output(build('main.js', ...loader, ...flags));
      const context = {};
      runInNewContext(script, context, { timeout: 3000 });
      assert.equal(context.view.type, 'div');
      assert.equal(context.view.props.children.props.children, 'yes');
    }
  }
});

test('JSX in .js matches .jsx for self-closing tags and expression attributes', t => {
  const source = `import React from 'react';
    const value = 'ok';
    const Button = ({ value }) => null;
    globalThis.result = <div><Button value={value} /></div>;`;
  const build = project(t, { 'main.js': source, 'main.jsx': source });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    for (const entry of ['main.js', 'main.jsx']) {
      const { script, read } = output(build(entry, ...flags));
      const context = {};
      runInNewContext(script, context, { timeout: 3000 });
      const view = context.result;
      assert.equal(view.type, 'div');
      assert.equal(typeof view.props.children.type, 'function');
      assert.equal(view.props.children.type({ value: 'unused' }), null);
      assert.equal(view.props.children.props.value, 'ok');
      if (flags.includes('--sourcemap')) {
        const map = JSON.parse(read('bundle.js.map'));
        const index = map.sources.findIndex(file => file.endsWith('/' + entry));
        assert.notEqual(index, -1);
        assert.equal(map.sourcesContent[index], source);
      }
    }
  }
});

test('dev detects JSX in .js on initial load and after edits', async t => {
  const { startDev } = makeProject(t, {
    'main.js': 'globalThis.view = <div><span value={1<2} /></div>;',
    'node_modules/react/package.json': JSON.stringify({ exports: { './jsx-runtime': './jsx-runtime.js' } }),
    'node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }',
  });
  const dev = await startDev('main.js');
  const events = dev.events();
  assert.equal((await events.nextEvent()).error, null);
  const check = async value => {
    const context = {};
    runInNewContext(await (await fetch(dev.url + 'bundle.js')).text(), context);
    assert.equal(context.view.type, 'div');
    assert.equal(context.view.props.children.type, 'span');
    assert.equal(context.view.props.children.props.value, value);
  };
  await check(true);
  await dev.edit('main.js', 'globalThis.view = <div><span value={2<1} /></div>;');
  assert.equal((await events.nextEvent()).error, null);
  await check(false);
});

test('ordinary .js regexes and comparisons retain their meaning with and without JSX', t => {
  const ordinary = `function declared() {} /<Tag>/.test('<Tag>');
    async function asynchronous() {} /<Tag>/.test('<Tag>');
    class Declared {} /<Tag>/.test('<Tag>');
    const pattern = new /<Tag>/.constructor('<Tag>');
    const literal = /[<>'"]/;
    const html = '<Tag />';
    const text = \`<Tag /> \${1<2 ? 'yes' : 'no'}\`;
    const comparisons = [1<2, 2>1, 1<=2, 2>=1, 1<<2, 8>>1];
    const call = () => 4;
    const comparedCall = call()<5;
    const of = 1, limit = 2
    of<limit && (globalThis.compared = of<limit && of / limit === 0.5);
    const division = (function() {} / 2);
    globalThis.ordinary = [pattern.test('<Tag>'), literal.test('<'), html, text, comparisons, comparedCall, Number.isNaN(division)];`;
  const mixed = `import './plain.js';
    function declared() {} /<Tag>/.test('<Tag>');
    const Items = () => null;
    for (const of of <Items />.props.items ?? []) globalThis.item = of;
    async function consume() { for await (const item of <Items />.props.items ?? []) return item; }
    globalThis.mixed = <div><span value={1<2 ? /<Tag>/.test('<Tag>') : false} /></div>;`;
  const build = project(t, { 'plain.js': ordinary, 'main.js': mixed });
  for (const flags of [[], ['--minify'], ['--loader:.js=jsx', '--minify']]) {
    const { script } = output(build('main.js', ...flags));
    const context = {};
    runInNewContext(script, context, { timeout: 3000 });
    assert.deepEqual(structuredClone(context.ordinary), [true, true, '<Tag />', '<Tag /> yes', [true, true, true, true, 4, 4], true, true]);
    assert.equal(context.compared, true);
    assert.equal(context.mixed.type, 'div');
    assert.equal(context.mixed.props.children.type, 'span');
    assert.equal(context.mixed.props.children.props.value, true);
  }
});

test('TSX, React JSX runtime, JSON, CSS and binary imports work together', t => {
  const bytes = Buffer.from([0, 255, 127, 195, 14, 29]);
  const build = project(t, {
    'app.tsx': `
      import data from './data.json';
      import image from './icons/badge.png';
      import './styles/main.css';
      const label: string = data.label;
      const view = <img src={image} alt={label} />;
      document.getElementById("root").innerHTML = view.type + ':' + view.props.alt;
      window.image = view.props.src;
    `,
    'data.json': JSON.stringify({ label: 'Café ☀' }),
    'styles/base.css': 'body { margin: 0 }',
    'styles/main.css': '@import "./base.css"; .icon { background: url("../icons/badge.png?v=1#badge") }',
    'icons/badge.png': bytes,
  });
  const result = build('app.tsx');
  const { html, script, read } = output(result);
  assert.match(html, /href="(?:\.\/)?bundle\.css"/);
  const root = {};
  const window = { document: { getElementById: id => id === 'root' && root } };
  window.window = window;
  runInNewContext(script, window, { timeout: 3000 });
  assert.equal(root.innerHTML, 'img:Café ☀');
  assert.match(window.image, /^\.\/assets\//);
  assert.deepEqual(readFileSync(join(result.out, window.image)), bytes);
  const css = read('bundle.css');
  assert.match(css, /body[^]*\.icon/);
  assert.ok(css.includes(window.image + '?v=1#badge'), css);
});

test('inline package CSS returns processed text without adding global styles', t => {
  const build = project(t, {
    'main.js': `import css from '@example/ui/themes/light.css?inline'; globalThis.theme = css;`,
    'both.js': `import '@example/ui/themes/light.css'; import './main.js';`,
    'node_modules/@example/ui/package.json': JSON.stringify({
      exports: { './themes/light.css': './src/theme.css' },
    }),
    'node_modules/@example/ui/src/theme.css': '@import "./base.css"; .light { color: teal; }',
    'node_modules/@example/ui/src/base.css': '.badge { background: url(./icon.svg#part) }',
    'node_modules/@example/ui/src/icon.svg': '<svg/>',
  });
  const result = build('main.js', '--minify', '--sourcemap');
  const { script, html, read } = output(result);
  const context = {};
  runInNewContext(script, context);
  assert.match(context.theme, /\.badge\{.*\.light\{color:teal\}/);
  const asset = context.theme.match(/url\("([^"]+)#part"\)/)[1];
  assert.equal(read(asset), '<svg/>');
  assert.doesNotMatch(html, /bundle\.css/);
  assert.equal(existsSync(join(result.out, 'bundle.css')), false);

  const both = output(build('both.js', '--minify'));
  const mixed = {};
  runInNewContext(both.script, mixed);
  assert.equal(mixed.theme, context.theme);
  assert.equal(both.read('bundle.css'), context.theme);
});

test('TypeScript enums preserve values, member references and numeric reverse mappings', t => {
  const build = project(t, {
    'values.ts': `
      export enum Folder { ALL = 'all', CATEGORY = 'category', Alias = ALL }
      export const enum Flags { None, Read = 1 << 2, Write = 1 << 3, Both = Read | Flags.Write }
      export declare const enum Ambient { Absent }
    `,
    'main.tsx': `
      import { Folder, Flags } from './values';
      let calls = 0;
      function sum(a: number, b: number): number { calls++; return a + b }
      enum Mixed {
        First = -2, Next, 'Combined' = sum(Flags.Read, Flags.Write) as number,
        Copy = Combined, 'not-an-identifier' = Folder.CATEGORY,
      }
      const folder: Folder = Folder.Alias;
      globalThis.result = [folder, Folder.all, Flags.None, Flags.Write, Flags.Both, Flags[12],
        Mixed.Next, Mixed[-1], Mixed.Copy, Mixed[12], Mixed['not-an-identifier'], Mixed.category, calls];
    `,
  });
  for (const args of [[], ['--minify']]) {
    const { script } = output(build('main.tsx', ...args));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), ['all', undefined, 0, 8, 12, 'Both',
      -1, 'Next', 12, 'Copy', 'category', undefined, 1]);
  }
});

test('type-only bindings do not load dependencies, but value and effect imports still run', t => {
  const build = project(t, {
    'main.ts': `
      import './effect';
      import { FaObject } from './no-runtime-module';
      import Model, { Error as Failure } from './missing';
      import * as API from './types';
      import { label as value } from './values';
      import { Mode, name } from './mixed';
      type Config = { fa?: FaObject; item: Model; errors: Failure[]; state: API.State };
      const mode: Mode = name;
      const copy: typeof value = \`\${value}\`;
      globalThis.result = [globalThis.effect, mode, copy];
    `,
    'effect.js': 'globalThis.effect = true;',
    'values.ts': 'export const label = "ready";',
    'mixed.ts': 'export type Mode = string; export const name = "dark";',
  });
  const { script } = output(build('main.ts'));
  const context = {};
  runInNewContext(script, context);
  assert.deepEqual(Array.from(context.result), [true, 'dark', 'ready']);
});

test('TypeScript import assignments preserve namespace and CommonJS runtime bindings', t => {
  const legacy = [
    'export namespace Value {',
    '  export let answer = 42;',
    '  export function read() { return answer; }',
    '}',
    'export const marker = "legacy";',
  ].join('\n');
  const main = [
    "import Legacy = require('./legacy');",
    'export import Alias = Legacy.Value;',
    'const before = Alias.answer;',
    'Alias.answer = 43;',
    'globalThis.result = [before, Alias.read(), Legacy.marker, Alias === Legacy.Value];',
  ].join('\n');
  const build = project(t, {
    'main.ts': main,
    'legacy.ts': legacy,
    'aliases.ts': `import Legacy = require('./legacy'); export import Alias = Legacy.Value; export import Copy = Alias;`,
    'reexport.ts': `import { Alias, Copy } from './aliases'; globalThis.result = [Alias === Copy, Alias.read(), Alias.answer];`,
    'plain.cjs': 'module.exports = function value() { return 7; }; module.exports.answer = 8;',
    'common.ts': `import CJS = require('./plain.cjs'); export import Copy = CJS; globalThis.result = [CJS(), Copy.answer, CJS === Copy];`,
    'assigned.ts': 'const value = { answer: 42 }; export = value;',
    'assigned-main.ts': `import Legacy = require('./assigned'); globalThis.result = Legacy.answer;`,
    'nested.ts': `export namespace Outer {
      export namespace Value { export let answer = 42; }
      export import Alias = Value;
      import Local = Value;
      export function read() { return Alias.answer + Local.answer; }
    }`,
    'nested-main.ts': `import { Outer } from './nested'; Outer.Alias.answer = 9; globalThis.result = [Outer.read(), Outer.Alias === Outer.Value];`,
  });
  for (const flags of [[], ['--minify']]) {
    const { script, read } = output(build('main.ts', '--sourcemap', ...flags));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), [42, 43, 'legacy', true]);
    const map = JSON.parse(read('bundle.js.map'));
    const plain = {};
    runInNewContext(output(build('main.ts', ...flags)).script, plain);
    assert.deepEqual(Array.from(plain.result), [42, 43, 'legacy', true]);
    assert.ok(map.sourcesContent.includes(main));
    assert.ok(map.sourcesContent.includes(legacy));
    const idx = map.sourcesContent.indexOf(main);
    const mappings = decodeSourceMapV3(map);
    const mapped = [[0, 'Legacy'], [1, 'Alias'], [4, 'Alias']];
    if (!flags.includes('--minify')) mapped.push([0, 'require'], [4, 'globalThis']);
    for (const [line, text] of mapped) {
      assert.ok(mappings.some(m => m.srcIdx === idx && m.origLine === line &&
        m.origCol === main.split('\n')[line].indexOf(text)),
      `missing ${text} source mapping (${flags}): ${JSON.stringify(mappings.filter(m => m.srcIdx === idx && m.origLine === line))}`);
    }
    const reexport = {};
    runInNewContext(output(build('reexport.ts', ...flags)).script, reexport);
    assert.deepEqual(Array.from(reexport.result), [true, 42, 42]);
    const common = {};
    runInNewContext(output(build('common.ts', ...flags)).script, common);
    assert.deepEqual(Array.from(common.result), [7, 8, true]);
    const assigned = {};
    runInNewContext(output(build('assigned-main.ts', ...flags)).script, assigned);
    assert.equal(assigned.result, 42);
    const nested = {};
    runInNewContext(output(build('nested-main.ts', ...flags)).script, nested);
    assert.deepEqual(Array.from(nested.result), [18, true]);
  }
});

test('inferred type-only imports ignore shadowed bindings and retain real runtime references', t => {
  const main = [
    'import {',
    '  Foo,',
    "} from './missing';",
    'import { Value } from "./real";',
    'import "./effect";',
    'interface I { x: Foo }',
    'export function f({ Foo }: { Foo: string }) { return Foo; }',
    'const arrow = (Foo: string) => `${Foo}`;',
    'function local() { let Foo = "lexical"; return Foo; }',
    'function hoisted() { const before = typeof Foo; var Foo = "hoisted"; return before; }',
    'const fields = { Foo: 1 };',
    'globalThis.result = [f({ Foo: "MAP_SENTINEL" }), arrow("arrow"), local(), hoisted(), fields.Foo, Value, globalThis.effect];',
  ].join('\n');
  const build = project(t, {
    'main.ts': main,
    'shadow-only.ts': `import { Foo } from './missing';
      interface I { x: Foo }
      export function f({ Foo }: { Foo: string }) { return Foo; }
      globalThis.result = f({ Foo: 'shadow' });`,
    'runtime.ts': `import { Foo } from './runtime-value'; type X = Foo; function f(Foo) { return Foo; }
      globalThis.result = [f('local'), Foo];`,
    'runtime-value.ts': 'export const Foo = "runtime";',
    'object.ts': `import { Foo } from './runtime-value'; type X = Foo; const f = (Foo) => ({ Foo });
      globalThis.result = [f('local').Foo, { Foo }.Foo];`,
    'export.ts': `import { Foo } from './runtime-value'; type X = Foo; export { Foo }; globalThis.result = 1;`,
    'export-main.ts': `import { Foo } from './export'; globalThis.result = Foo;`,
    'real.ts': 'export const Value = "real";',
    'effect.js': 'globalThis.effect = "effect";',
  });
  for (const flags of [[], ['--minify']]) {
    const { script, read } = output(build('main.ts', '--sourcemap', ...flags));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), ['MAP_SENTINEL', 'arrow', 'lexical', 'undefined', 1, 'real', 'effect']);
    assert.doesNotMatch(script, /missing/);
    const map = JSON.parse(read('bundle.js.map'));
    const shadow = {};
    runInNewContext(output(build('shadow-only.ts', ...flags)).script, shadow);
    assert.equal(shadow.result, 'shadow');
    const idx = map.sourcesContent.indexOf(main);
    assert.notEqual(idx, -1);
    const mappings = decodeSourceMapV3(map);
    const mapped = flags.includes('--minify') ? [] : [[6, 'return'], [11, '"MAP_SENTINEL"']];
    for (const [line, text] of mapped) {
      assert.ok(mappings.some(m => m.srcIdx === idx && m.origLine === line &&
        m.origCol === main.split('\n')[line].indexOf(text)),
      `missing ${text} source mapping (${flags}): ${JSON.stringify(mappings.filter(m => m.srcIdx === idx && m.origLine === line))}`);
    }
    if (flags.includes('--minify')) {
      const line = main.split('\n')[6];
      for (const col of [line.indexOf('Foo'), line.lastIndexOf('Foo')]) {
        assert.ok(mappings.some(m => m.srcIdx === idx && m.name === 'Foo' && m.origLine === 6 && m.origCol === col),
          `missing Foo at column ${col}: ${JSON.stringify(mappings.filter(m => m.srcIdx === idx && m.origLine === 6))}`);
      }
    }
    for (const [entry, expected] of [['runtime.ts', ['local', 'runtime']], ['object.ts', ['local', 'runtime']],
      ['export-main.ts', 'runtime']]) {
      const next = {};
      runInNewContext(output(build(entry, ...flags)).script, next);
      assert.deepEqual(Array.isArray(expected) ? Array.from(next.result) : next.result, expected);
    }
  }
});

test('TypeScript expression positions erase types in default, minified and mapped builds', t => {
  const source = [
    "import { call as importedCall } from './helpers';",
    "const value: unknown = 'ok';",
    "const source = { delete() { return 'deleted'; } };",
    "const alias = importedCall;",
    "const e = importedCall; const t = source; type T = string;",
    "const api = { call: importedCall };",
    "const remove = (value: unknown): unknown => value;",
    "const cachedData = 'cached'; const displayedData = 'displayed';",
    "const enabled = true;",
    "const SelectionAwareListPage = <T,>(props: { value?: T }) => props.value ?? null;",
    "const ListPage = () => 'plain';",
    "const conditional = enabled ? (cachedData, displayedData): unknown[] => remove(displayedData ?? cachedData) : undefined;",
    "const single = enabled ? (value): string => value : undefined;",
    "const falseArrow = !enabled ? (value) : a => a;",
    "const reference = enabled ? SelectionAwareListPage<string> : ListPage;",
    "const fallback = !enabled ? SelectionAwareListPage<string> : ListPage;",
    "class View { static contextType = 'context'; declare context: React.ContextType<typeof IntegrationWizardTelemetryContext>; render() { return this.context; } }",
    "const view = new View(); view.context = 'ready';",
    "globalThis.result = {",
    "  assertion: `value=${<string>value}`,",
    "  nested: `nested ${`inner ${<string>value}`}`,",
    "  conditional: enabled ? <string>value : <string>value[0],",
    "  arrow: [conditional('cached', 'displayed'), conditional('cached', null), single('one')],",
    "  generic: [importedCall<string, typeof source.delete>('DELETE', source.delete) === source.delete,",
    "    alias<string, typeof source.delete>('ALIAS', source.delete) === source.delete,",
    "    api.call<string, typeof source.delete>('API', source.delete) === source.delete,",
    "    e<T, typeof t.delete>('EXACT', t.delete) === t.delete],",
    "  reference: [reference({ value: 'component' }), fallback(), [SelectionAwareListPage<string>][0] === SelectionAwareListPage],",
    "  comparison: [1 < 2, 3 > 2, 1 < 2 ? 'yes' : 'no', 1 < 2 && 3 > 2, falseArrow('identity')],",
    "  context: [View.contextType, view.render()],",
    "};",
  ].join('\n');
  const build = project(t, {
    'main.ts': source,
    'helpers.ts': 'export function call<T, U>(name: string, fn: U): U { return fn; }',
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const result = build('main.ts', ...flags);
    const { script, read } = output(result);
    const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
    assert.doesNotMatch(script, /<string>|: unknown\[\]|: string|typeof source\.delete|<T,>|React\.ContextType|declare context/);
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)), {
      assertion: 'value=ok',
      nested: 'nested inner ok',
      conditional: 'ok',
      arrow: ['displayed', 'cached', 'one'],
      generic: [true, true, true, true],
      reference: ['component', 'plain', true],
      comparison: [true, true, 'yes', true, 'identity'],
      context: ['context', 'ready'],
    });
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read('bundle.js.map'));
      assert.ok(map.sourcesContent.includes(source));
      const srcIdx = map.sourcesContent.indexOf(source);
      const mappings = decodeSourceMapV3(map);
      const original = source.split('\n');
      if (flags.includes('--minify')) {
        const line = original.findIndex(text => text.includes('importedCall<string'));
        assert.ok(mappings.some(m => m.srcIdx === srcIdx && m.origLine === line &&
          original[line].slice(m.origCol).startsWith('importedCall')), 'generic call must retain its original name mapping');
      } else {
        const line = original.findIndex(text => text.includes('assertion:'));
        assert.ok(mappings.some(m => m.srcIdx === srcIdx && m.origLine === line &&
          original[line].slice(m.origCol).startsWith('assertion')), 'template assertion must retain its source mapping');
      }
    }
  }
});

test('TypeScript expression positions distinguish JSX generic tags from component references', t => {
  const build = project(t, {
    'main.tsx': `
      const SelectionAwareListPage = <T,>(props: { value?: T }) => props.value ?? null;
      const ListPage = () => 'plain';
      const enabled = true;
      const reference = enabled ? SelectionAwareListPage<string> : ListPage;
      const element = <SelectionAwareListPage<string> value="jsx" />;
      const nested = <SelectionAwareListPage<Array<string>> value={['nested']} />;
      globalThis.result = [reference({ value: 'component' }), element.type === SelectionAwareListPage,
        element.props.value, nested.type === SelectionAwareListPage, nested.props.value[0]];
    `,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const result = build('main.tsx', ...flags);
    const { script } = output(result);
    const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), ['component', true, 'jsx', true, 'nested']);
  }
});

test('TypeScript abstract class fields and method signatures erase without dropping runtime members', t => {
  const source = [
    'abstract class Base {',
    '  abstract searchResultsComponent: string;',
    '  protected abstract field?: string;',
    '  abstract readonly fixed: string',
    '  abstract [computed()]: string;',
    '  abstract read(value: string): string;',
    '  abstract get value(): string;',
    '  abstract set value(value: string);',
    '  public abstract missing()',
    '  concrete = "field";',
    '  static label = "label";',
    '  abstract() { return "method named abstract"; }',
    '}',
    'class Child extends Base {',
    '  searchResultsComponent = "runtime";',
    '  read(value: string): string { return value; }',
    '  get value(): string { return "get"; }',
    '  set value(value: string) { this.concrete = value; }',
    '}',
    'function computed() { globalThis.computed = (globalThis.computed ?? 0) + 1; return "computed"; }',
    'const child = new Child(); child.value = "set";',
    'globalThis.result = [Object.hasOwn(new Base(), "searchResultsComponent"), Object.hasOwn(new Base(), "field"),',
    '  Object.hasOwn(new Base(), "fixed"), Object.hasOwn(new Base(), "computed"),',
    '  typeof Base.prototype.read, typeof Base.prototype.missing, "value" in Base.prototype,',
    '  Object.hasOwn(child, "searchResultsComponent"), child.searchResultsComponent, child.read("read"), child.concrete,',
    '  child.abstract(), Base.label, globalThis.computed ?? 0];',
  ].join('\n');
  const simple = 'abstract class Base { abstract searchResultsComponent: string; } globalThis.result = Base;';
  const build = project(t, { 'main.ts': source, 'simple.ts': simple });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const simpleResult = build('simple.ts', ...flags);
    const { script: simpleScript } = output(simpleResult);
    const simpleSyntax = spawnSync(process.execPath, ['--check', join(simpleResult.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(simpleSyntax.status, 0, simpleSyntax.stderr);
    const simpleContext = {};
    runInNewContext(simpleScript, simpleContext);
    assert.equal(typeof simpleContext.result, 'function');
    assert.equal(Object.hasOwn(new simpleContext.result(), 'searchResultsComponent'), false);
    const result = build('main.ts', ...flags);
    const { script, read } = output(result);
    const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr);
    assert.doesNotMatch(script, /abstract (?:searchResultsComponent|field|fixed|read|missing|get|set)|: string|: void/);
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), [
      false, false, false, false, 'undefined', 'undefined', false, true, 'runtime', 'read', 'set',
      'method named abstract', 'label', 0,
    ]);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read('bundle.js.map'));
      const idx = map.sourcesContent.indexOf(source);
      assert.notEqual(idx, -1);
      const line = source.split('\n').findIndex(text => text.includes('read(value: string): string { return value; }'));
      if (flags.includes('--minify')) {
        assert.ok(decodeSourceMapV3(map).some(m => m.srcIdx === idx && m.origLine === line &&
          m.name === 'value' && m.origCol === source.split('\n')[line].indexOf('value')),
          'concrete method parameter must retain its original name mapping');
      } else {
        assert.ok(decodeSourceMapV3(map).some(m => m.srcIdx === idx && m.origLine === line &&
          source.split('\n')[line].slice(m.origCol).startsWith('read')), 'concrete method must retain its source mapping');
      }
    }
  }
});

test('TypeScript multiline return types preserve arrow grammar and source maps in every mode', async t => {
  const sources = {
    'object.ts': [
      'const transform = (value: { items?: Array<string> }): {',
      '  items?: Array<string>',
      '} => {',
      '  return value ?? {};',
      '};',
      "globalThis.result = transform({ items: ['ok'] });",
    ].join('\n'),
    'async.ts': [
      'const transform = async (value: { items?: Array<string> }): Promise<{',
      '  items?: Array<string>',
      '}> => {',
      '  return value ?? {};',
      '};',
      "globalThis.result = transform({ items: ['ok'] });",
    ].join('\n'),
    'predicate.ts': [
      'type Item = { update: unknown } | { delete: unknown };',
      'const items: Item[] = [{ update: true }];',
      'globalThis.result = items.filter((',
      '  item',
      '): item is Extract<',
      '  Item,',
      '  { update: unknown }',
      "> => 'update' in item);",
    ].join('\n'),
  };
  const build = project(t, sources);
  const position = (text, token) => {
    const index = text.indexOf(token);
    assert.notEqual(index, -1, `missing ${token}`);
    const lines = text.slice(0, index).split('\n');
    return [lines.length - 1, lines.at(-1).length];
  };
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    for (const [entry, source] of Object.entries(sources)) {
      const result = build(entry, ...flags);
      const { script, read } = output(result);
      const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
      assert.equal(checked.status, 0, `${entry} ${flags}: ${checked.stderr}`);
      assert.doesNotMatch(script, /\)[ \t]*(?:\r\n|[\n\r\u2028\u2029])[ \t]*=>/, `${entry} ${flags}`);
      assert.doesNotMatch(script, /Array<|Promise<|Extract<|item is/, `${entry} ${flags}`);
      const context = {};
      runInNewContext(script, context);
      const value = await context.result;
      if (entry === 'predicate.ts') {
        assert.deepEqual(Array.from(value, item => item.update), [true]);
      } else {
        assert.deepEqual(Array.from(value.items), ['ok']);
      }
      if (flags.includes('--sourcemap')) {
        const map = JSON.parse(read('bundle.js.map'));
        const idx = map.sourcesContent.indexOf(source);
        assert.notEqual(idx, -1);
        const mappings = decodeSourceMapV3(map);
        const parameter = entry === 'predicate.ts' ? 'item' : 'value';
        const original = source.split('\n');
        const parameterLine = entry === 'predicate.ts' ? 3 : 0;
        assert.ok(mappings.some(m => m.srcIdx === idx && m.origLine === parameterLine &&
          (flags.includes('--minify') ? m.name === parameter : m.origCol === original[parameterLine].indexOf(parameter))),
        `${entry} ${flags}: parameter mapping`);
        if (!flags.includes('--minify')) {
          const [genLine, genCol] = position(script, '=>');
          const [origLine, origCol] = position(source, '=>');
          assert.ok(mappings.some(m => m.srcIdx === idx && m.genLine === genLine && m.genCol === genCol &&
            m.origLine === origLine && m.origCol === origCol), `${entry}: arrow mapping`);
          if (entry !== 'predicate.ts') {
            const line = 3;
            assert.ok(mappings.some(m => m.srcIdx === idx && m.origLine === line &&
              m.origCol === original[line].indexOf('return')), `${entry}: body mapping`);
          }
        }
      }
    }
  }
});

test('TypeScript abstract function fields preserve ASI and optional initialized fields erase in every mode', t => {
  const source = [
    'abstract class Base {',
    '  abstract addData: (id: string) => void',
    '  /**',
    '   * Read data.',
    '   */',
    '  abstract getData: (id: string) => string;',
    '  abstract getOther: (id: string) => void',
    '  abstract getLast: (id: string) => string',
    '  getValue(id: string): string { return id; }',
    '}',
    'class Model {',
    "  value? = '';",
    "  other?: string = 'other';",
    '}',
    'const model = new Model();',
    'globalThis.result = [model.value, model.other, new Base().getValue("ok"),',
    '  Object.hasOwn(Base.prototype, "addData"), Object.hasOwn(Base.prototype, "getData"),',
    '  Object.hasOwn(Base.prototype, "getOther"), Object.hasOwn(Base.prototype, "getLast")];',
  ].join('\n');
  const build = project(t, { 'main.ts': source });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const result = build('main.ts', ...flags);
    const { script, read } = output(result);
    const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(checked.status, 0, `${flags}: ${checked.stderr}`);
    assert.doesNotMatch(script, /abstract\b|(?:getData|addData|getOther|getLast)\s*[:;?]|value\?\s*=|other\?\s*[:=]/);
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), ['', 'other', 'ok', false, false, false, false]);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read('bundle.js.map'));
      const idx = map.sourcesContent.indexOf(source);
      assert.notEqual(idx, -1);
      const mappings = decodeSourceMapV3(map);
      const line = source.split('\n').findIndex(text => text.includes('getValue(id: string): string {'));
      assert.ok(mappings.some(m => m.srcIdx === idx && m.origLine === line &&
        (flags.includes('--minify') ? m.name === 'id' : m.origCol === source.split('\n')[line].indexOf('getValue'))),
      `${flags}: concrete method mapping`);
    }
  }
});

test('TypeScript parenthesized return types preserve regex, comparisons and nested arrows in every mode', t => {
  const source = [
    'type A = { a: string };',
    'type B = { b: number };',
    'const transform = (value: A): (A & B) => ({ ...value, b: 42 });',
    'const union = (value: A): ((A & B) | A) => value;',
    'const bare = (value: A): (A) => /ok/.test(value.a) && 1 < 2;',
    'const fn = (): (x: A) => A => value => value;',
    'const choice = false ? (x) : a => a;',
    'globalThis.result = [transform({ a: "ok" }), union({ a: "union" }), bare({ a: "ok" }),',
    '  fn()({ a: "nested" }), choice("choice")];',
  ].join('\n');
  const build = project(t, { 'main.ts': source });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const result = build('main.ts', ...flags);
    const { script, read } = output(result);
    const checked = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(checked.status, 0, `${flags}: ${checked.stderr}`);
    assert.doesNotMatch(script, /A\s*[&|]\s*B|:\s*\(A\)|: A/);
    assert.match(script, /\/ok\/\.test/);
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [
      { a: 'ok', b: 42 }, { a: 'union' }, true, { a: 'nested' }, 'choice',
    ]);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read('bundle.js.map'));
      assert.ok(map.sourcesContent.includes(source));
      assert.ok(decodeSourceMapV3(map).length);
    }
  }
});

test('invalid TypeScript enum members report the source position', t => {
  const build = project(t, {
    'string.ts': `enum Folder { A = 'a', B }`,
    'missing.ts': `enum State { A = , B }`,
    'computed.ts': `enum State { ['A' + 'B'] = 2 }`,
  });

  for (const entry of ['string.ts', 'missing.ts', 'computed.ts']) {
    const result = build(entry);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /enum .*at byte \d+/i);
  }
});

test('runtime TypeScript namespaces and legacy modules export values in default and minified builds', t => {
  const countries = [
    'export namespace Countries {',
    '  export const code = "NAMESPACE_MAP_SENTINEL";',
    '  export namespace OnlyTypes {',
    '    export interface Item {}',
    '  }',
    '  export function get() { return code; }',
    '}',
    'export module Legacy {',
    '  export const code = "legacy";',
    '}',
    'export namespace TypesOnly { export interface Item {} }',
    'declare namespace Ambient { const missing: string; }',
  ].join('\n');
  const build = project(t, {
    'countries.ts': countries,
    'barrel.ts': `export * from './countries';`,
    'main.ts': `import { Countries, Legacy } from './countries';
      globalThis.result = [Countries.code, Countries.get(), Legacy.code, Object.keys(Countries).sort()];`,
    'barrel-main.ts': `import { Countries } from './barrel'; globalThis.result = Countries.get();`,
    'wrapped.cjs': `const ns = require('./countries'); globalThis.result = [ns.Countries.get(), ns.Legacy.code];`,
  });
  for (const flags of [[], ['--minify']]) {
    const { script, read } = output(build('main.ts', '--sourcemap', ...flags));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)),
      ['NAMESPACE_MAP_SENTINEL', 'NAMESPACE_MAP_SENTINEL', 'legacy', ['code', 'get']]);
    assert.doesNotMatch(script, /TypesOnly|Ambient|missing/);
    const map = JSON.parse(read('bundle.js.map'));
    assert.ok(map.sourcesContent.includes(countries));
    const srcIdx = map.sourcesContent.indexOf(countries);
    const original = countries.split('\n');
    const marker = original[1].indexOf('NAMESPACE_MAP_SENTINEL');
    const mappings = decodeSourceMapV3(map);
    if (flags.includes('--minify')) {
      const getLine = original.findIndex(line => line.includes('function get'));
      assert.ok(mappings.some(m => m.srcIdx === srcIdx && m.name === 'get' && m.origLine === getLine &&
        m.origCol === original[getLine].indexOf('get')),
        `namespace function must map to its original line and column: ${JSON.stringify(mappings.filter(m => m.srcIdx === srcIdx))}`);
    } else {
      assert.ok(mappings.some(m => m.srcIdx === srcIdx && m.origLine === 1 &&
        original[m.origLine].slice(m.origCol).startsWith('"NAMESPACE_MAP_SENTINEL"') && m.origCol === marker - 1),
        'namespace literal must map to its original line and column');
    }
    const barrel = {};
    runInNewContext(output(build('barrel-main.ts', ...flags)).script, barrel);
    assert.equal(barrel.result, 'NAMESPACE_MAP_SENTINEL');
    const wrapped = {};
    runInNewContext(output(build('wrapped.cjs', ...flags)).script, wrapped);
    assert.deepEqual(Array.from(wrapped.result), ['NAMESPACE_MAP_SENTINEL', 'legacy']);
  }
});

test('merged and nested TypeScript namespaces preserve live values and private bindings', t => {
  const build = project(t, {
    'state.ts': `
      export namespace State {
        export let value = 1;
        export const code = 'first';
        export function read() { return value; }
        export function shadow(value: number) { return value; }
        const secret = 'private';
        export function privateRead() { return secret; }
        export namespace Inner { export const a = 2; }
      }
      export namespace State {
        export function increment() { value++; }
        export function view() { return { value }; }
        export namespace Inner { export function total() { return a + value; } }
      }
      export module State { export const legacy = 'legacy'; }
      export namespace Dotted.Inner { export const key = 'dotted'; }
      export namespace Dotted { export namespace Inner { export function read() { return key; } } }
      namespace Local { export const value = 3; namespace Private { export const value = 4; } export function read() { return Private.value; } }
      export { Local };
    `,
    'main.ts': `import { State, Dotted, Local } from './state';
      State.increment();
      const before = State.read();
      State.value = 8;
      globalThis.result = [before, State.read(), State.view().value, State.shadow(5), State.privateRead(),
        State.Inner.a, State.Inner.total(), Dotted.Inner.key, Dotted.Inner.read(), Local.value, Local.read(),
        State.legacy, Object.keys(State).sort(), Object.keys(State.Inner).sort(), Object.keys(Local).sort()];`,
  });
  for (const flags of [[], ['--minify']]) {
    const { script } = output(build('main.ts', '--sourcemap', ...flags));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [
      2, 8, 8, 5, 'private', 2, 10, 'dotted', 'dotted', 3, 4, 'legacy',
      ['Inner', 'code', 'increment', 'legacy', 'privateRead', 'read', 'shadow', 'value', 'view'],
      ['a', 'total'], ['read', 'value'],
    ]);
  }
});

test('runtime namespaces coexist with functions, classes and enums and erase type-only declarations', t => {
  const build = project(t, {
    'merged.ts': `
      export function Callable() { return 1; }
      export namespace Callable { export const label = 'function'; }
      export class Box { value = 2; }
      export namespace Box { export function make() { return new Box().value; } }
      export enum Mode { Ready }
      export namespace Mode { export const label = 'enum'; }
      export namespace Types { export interface Item {} export namespace Inner { export type Value = number; } }
    `,
    'main.ts': `import { Callable, Box, Mode } from './merged';
      globalThis.result = [Callable(), Callable.label, Box.make(), Mode.Ready, Mode.label];`,
  });
  for (const flags of [[], ['--minify']]) {
    const { script } = output(build('main.ts', ...flags));
    const context = {};
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.result), [1, 'function', 2, 0, 'enum']);
    assert.doesNotMatch(script, /Types|Item|Value/);
  }
});

test('ES modules, directory imports, CommonJS cycles and dynamic imports survive minification', async t => {
  const build = project(t, {
    'main.ts': `
      import { increment } from './lib';
      const a = require('./a.cjs');
      const again = require('./a.cjs');
      globalThis.done = import('./lazy.js').then(({ value }) =>
        [increment(value), a.label, a === again, globalThis.calls, process.env.NODE_ENV]);
    `,
    'lib/index.ts': 'export function increment(n: number) { return n + 1 }',
    'a.cjs': `
      globalThis.calls = (globalThis.calls || 0) + 1;
      exports.label = 'A';
      exports.label += require('./b.cjs');
    `,
    'b.cjs': "module.exports = 'B' + require('./a.cjs').label;",
    'lazy.js': 'export const value = 41;',
  });
  let devSize;
  for (const mode of ['development', 'production']) {
    const result = mode === 'development' ? build('main.ts') : build('main.ts', '--minify');
    const { html, script } = output(result);
    assert.doesNotMatch(html, /bundle\.css/);
    assert.equal(existsSync(join(result.out, 'bundle.css')), false);
    const window = {};
    window.globalThis = window;
    window.location = { href: 'http://localhost/' };
    window.document = {
      currentScript: { src: 'http://localhost/bundle.js' },
      head: {
        appendChild(el) {
          const file = el.src.replace(/^https?:\/\/[^/]+\//, '');
          const chunkSrc = readFileSync(join(result.out, file), 'utf8');
          queueMicrotask(() => { runInNewContext(chunkSrc, window, { timeout: 3000 }); el.onload?.(); });
        },
      },
      createElement() { return { src: '', async: false, onload: null, onerror: null }; },
    };
    runInNewContext(script, window, { timeout: 3000 });
    assert.deepEqual(Array.from(await window.done), [42, 'ABA', true, 1, mode]);
    if (mode === 'development') devSize = script.length;
    else assert.ok(script.length < devSize);
  }
});

function verifyLinked(t, files, expected) {
  const build = project(t, { ...files, 'wrapped.cjs': `require('./main.js');` });
  for (const entry of ['main.js', 'wrapped.cjs']) {
    for (const flags of [[], ['--minify']]) {
      const { script } = output(build(entry, ...flags));
      const context = {};
      runInNewContext(script, context, { timeout: 1000 });
      assert.deepEqual(JSON.parse(JSON.stringify(context.result)), expected, `${entry} ${flags.join(' ')}`);
    }
  }
}

test('conditional object keys stay literal while imported values remain live', t => {
  verifyLinked(t, {
    'axis.js': `export let c = 'width'; export function rotate() { c = 'height'; }`,
    'main.js': `
      import { c as y, rotate } from './axis.js';
      function offset(c, p, u, f, l) {
        return c ? { x: p*u, y: f*l } : { x: f*l, y: p*u };
      }
      function snapshot(active) {
        return active ? y : { y, [y]: y, value: active ? null : { x: 0, y: y } };
      }
      globalThis.result = [offset(true, 2, 3, 4, 5), offset(false, 2, 3, 4, 5), snapshot(true)];
      rotate();
      globalThis.result.push(snapshot(false));
    `,
  }, [
    { x: 6, y: 20 }, { x: 20, y: 6 }, 'width',
    { y: 'height', height: 'height', value: { x: 0, y: 'height' } },
  ]);
});

test('for-of separators are not references to a binding named of', t => {
  verifyLinked(t, {
    'values.js': `export const values = [2, 3];`,
    'main.js': `
      import { values as of } from './values.js';
      let item;
      const output = [];
      for (item of of) output.push(item);
      for (const value of
        of) output.push(value * 2);
      globalThis.result = [output, { of }];
    `,
  }, [[2, 3, 4, 6], { of: [2, 3] }]);
});

test('private and computed methods link imports and keep loop bindings local', t => {
  verifyLinked(t, {
    'helpers.js': `export function scale(value) { return value * 2; }`,
    'main.js': `
      import { scale } from './helpers.js';
      class Entries {
        #values = [2, 3];
        #total(offset) {
          let sum = offset;
          for (const value of this.#values) sum += scale(value);
          return sum;
        }
        *[Symbol.iterator]() {
          for (const [index, value] of this.#values.entries()) yield [index, scale(value)];
        }
        total() { return this.#total(1); }
      }
      const entries = new Entries();
      globalThis.result = [entries.total(), ...entries];
    `,
  }, [11, [0, 4], [1, 6]]);
});

test('quoted getters read live imports and computed methods can shadow them', t => {
  verifyLinked(t, {
    'handlers.js': `export let value = 1; export function increment() { value++; }`,
    'main.js': `
      import { increment, value } from './handlers.js';
      const props = {
        get "on:input"() { return (increment); },
        get "data-value"() { return (value); },
        ['read'](value) { return value; },
      };
      globalThis.result = [props['data-value'], props.read(7)];
      props['on:input']();
      globalThis.result.push(props['data-value']);
    `,
  }, [1, 7, 2]);
});

test('a loop binding shadows imports through the entire if/else statement only', t => {
  verifyLinked(t, {
    'outer.js': `export const check = 'outside';`,
    'main.js': `
      import { check } from './outer.js';
      const seen = [];
      for (const check of [1, 2, 3]) {
        if (check === 1) { seen.push(check); }
        else if (check === 2) { seen.push(check * 2); }
        else { seen.push(check * 3); }
      }
      for (const check of [4, 5])
        if (check === 4) seen.push(check);
        else seen.push(check * 2);
      seen.push(check);
      if (globalThis.skip) for (const check of []) seen.push(check);
      else seen.push(check);
      globalThis.result = seen;
    `,
  }, [1, 4, 9, 4, 10, 'outside', 'outside']);
});

test('default imports stay distinct from switch-case var bindings and their reassignments', t => {
  const files = {
    'dep.cjs': `module.exports = function dep(value, other) { globalThis.calls.push([value, other]); return value; };`,
    'wrapped.cjs': `require('./main.js');`,
    'main.js': `
      import e from './dep.cjs';
      import t from './dep.cjs';
      globalThis.calls = [];
      globalThis.imported = e;
      function outer() {
        var l = t;
        var n = {
          attempt:function(e) {
            var before = t;
            switch(e.tag) {
              case 3:
                var t = e.stateNode;
                t.hydrate && function(e, t) { l(e, t); }(t, t.firstPendingTime);
                break;
              case 13:
                t = 'local';
                l(e, t);
            }
            return before;
          }
        };
        return n;
      }
      globalThis.result = outer();
      export {};
    `,
  };
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const result = project(t, files)('wrapped.cjs', ...flags);
    const { script } = output(result);
    const syntax = spawnSync(process.execPath, ['--check', join(result.out, 'bundle.js')], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
    const context = {};
    runInNewContext(script, context, { timeout: 1000 });
    assert.equal(typeof context.result.attempt, 'function');
    assert.equal(typeof context.imported, 'function');
    assert.equal(context.result.attempt({ tag: 3, stateNode: { hydrate: false } }), undefined);
    const node = { tag: 3, stateNode: { hydrate: true, firstPendingTime: 42 } };
    assert.equal(context.result.attempt(node), undefined);
    assert.equal(context.result.attempt({ tag: 13 }), undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(context.calls)), [[node.stateNode, 42], [{ tag: 13 }, 'local']]);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(result.out, 'bundle.js.map'), 'utf8'));
      assert.ok(decodeSourceMapV3(map).some(entry =>
        entry.name === 'before' && map.sources[entry.srcIdx].endsWith('/main.js')));
    }
  }
});

test('labels after control headers are distinct from parameters and imports', t => {
  verifyLinked(t, {
    'event.js': `export const fallback = 'other';`,
    'main.js': `
      import { fallback } from './event.js';
      function extract(type, b) {
        if (b) b: {
          switch (type) {
            case 'start': b = 'started'; break b;
            case 'end': b = 'ended'; break b;
          }
          b = fallback;
        } else b = 'disabled';
        return b;
      }
      if (globalThis.enabled !== false) fallback: {
        globalThis.result = [extract('start', true), extract('end', true), extract('', true), extract('', false)];
        break fallback;
      }
    `,
  }, ['started', 'ended', 'other', 'disabled']);
});

test('a production guard before a comma does not remove draft finalization', t => {
  verifyLinked(t, {
    'main.js': `
      function finalize(note) {
        const { proxy, revoke } = Proxy.revocable(note, {});
        const notes = [proxy];
        if ('production' !== process.env.NODE_ENV && notes === proxy && fail(), notes[0] === proxy) {
          notes[0] = note;
        }
        revoke();
        return notes[0].id;
      }
      globalThis.result = finalize({ id: 7 });
    `,
  }, 7);
});

test('short-circuit folding preserves lower-precedence expressions and their effects', t => {
  verifyLinked(t, {
    'main.js': `
      const events = [];
      if (true || fail(), events.push('checked'), false) events.push('wrong');
      if (false && fail() ? false : true) events.push('kept');
      globalThis.result = events;
    `,
  }, ['checked', 'kept']);
});

test('a ternary with an object arm still replaces NODE_ENV in the browser', t => {
  const build = project(t, {
    'main.js': `process.env.NODE_ENV === 'production'
      ? { ok: globalThis.result = 'production' }
      : { ok: globalThis.result = 'development' };`,
  });
  for (const flags of [[], ['--minify']]) {
    const { script } = output(build('main.js', ...flags));
    const context = {};
    runInNewContext(script, context, { timeout: 1000 });
    assert.equal(context.result, flags.length ? 'production' : 'development');
  }
});

test('folded if conditions keep expression context and resume before branching', t => {
  verifyLinked(t, {
    'main.js': `
      const events = [];
      false ? require('./missing.js') : async function ready() {};
      (true) ? async function run() {} : require('./missing.js');
      function* steps() {
        if (yield 7) events.push('wrong');
        if ({ ok: true }.ok) events.push('object');
        if (function () { return true }()) events.push('function');
      }
      const iter = steps();
      const first = iter.next();
      const last = iter.next(false);
      globalThis.result = [first.value, last.done, events];
    `,
  }, [7, true, ['object', 'function']]);
});

test('nested base classes keep each method and its local declarations in scope', t => {
  verifyLinked(t, {
    'defaults.js': `export const initial = 4;`,
    'main.js': `
      import { initial } from './defaults.js';
      const index = 5, result = initial;
      class Comments extends class extends class {
        first() { return result; }
      } {
        adjust(values) {
          if (!values.length) return initial;
          let result = null, index = values.length;
          for (; result === null && index > 0;) result = values[--index];
          return result;
        }
      } {
        last(values) { return this.first() + this.adjust(values); }
      }
      const comments = new Comments();
      globalThis.result = [index, comments.last([1, 2]), comments.last([])];
    `,
  }, [5, 6, 8]);
});

test('missing dependencies fail with the import and its source file', t => {
  const build = project(t, { 'broken.js': "import './missing.js';" });
  const result = build('broken.js');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing\.js/);
  assert.match(result.stderr, /broken\.js/);
  assert.equal(existsSync(join(result.out, 'index.html')), false);
});
