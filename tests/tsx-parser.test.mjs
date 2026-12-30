import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const source = `interface IOption { key: string }
const list = [{ name: 'first' }, { name: 'second' }];
const StyledTitle = 'StyledTitle';
const identity = <T,>(value: T): T => value;
const invoke = <T,>(callback: (value: T) => T): ((value: T) => T) => callback;
const generic = identity<IOption>({ key: 'generic' });
const ordinary = list.map<IOption>(({ name }) => ({ key: name }));
const value = list?.map?.<IOption>(({ name }) => ({ key: name }));
const optional = list?.map?.<Array<IOption>>(({ name }) => [{ key: name }]);
const missing = (null as typeof list | null)?.map?.<IOption>(({ name }) => ({ key: name }));
const called = invoke?.<string>((value) => value)('called');
const nested = list?.map?.<object>(({ name }) => <StyledTitle><span>{name}</ span></ StyledTitle>);
export const view = <div>ok</ div>;
const styled = <StyledTitle>styled</ StyledTitle>;
const fragment = <><div>one</ div><span>two</ span></ >;
globalThis.result = { generic, ordinary, value, optional, missing, called, nested, view, styled, fragment };
`;

const runtimeFiles = {
  'node_modules/react/package.json': JSON.stringify({ exports: { './jsx-runtime': './jsx-runtime.js' } }),
  'node_modules/react/jsx-runtime.js': `
    export function jsx(type, props) { return { type, props }; }
    export const jsxs = jsx;
    export const Fragment = 'fragment';`,
};

function read(out, file) {
  return readFileSync(join(out, file), 'utf8');
}

function evaluate(out, ctx = {}) {
  runInNewContext(read(out, 'bundle.js'), ctx, { timeout: 3000 });
  return ctx;
}

test('TSX optional generic calls and closing tag whitespace build in default and minified modes', t => {
  const { dir } = makeProject(t, {
    'main.tsx': source,
    'node_modules/react/package.json': JSON.stringify({ exports: { './jsx-runtime': './jsx-runtime.js' } }),
    'node_modules/react/jsx-runtime.js': `
      export function jsx(type, props) { return { type, props }; }
      export const jsxs = jsx;
      export const Fragment = 'fragment';`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', flags);
    const out = join(dir, 'dist');
    const script = read(out, 'bundle.js');
    const ctx = {};
    runInNewContext(script, ctx, { timeout: 3000 });
    const result = JSON.parse(JSON.stringify(ctx.result));
    assert.deepEqual(result, {
      generic: { key: 'generic' },
      ordinary: [{ key: 'first' }, { key: 'second' }],
      value: [{ key: 'first' }, { key: 'second' }],
      optional: [[{ key: 'first' }], [{ key: 'second' }]],
      called: 'called',
      nested: [
        { type: 'StyledTitle', props: { children: { type: 'span', props: { children: 'first' } } } },
        { type: 'StyledTitle', props: { children: { type: 'span', props: { children: 'second' } } } },
      ],
      view: { type: 'div', props: { children: 'ok' } },
      styled: { type: 'StyledTitle', props: { children: 'styled' } },
      fragment: { type: 'fragment', props: { children: [
        { type: 'div', props: { children: 'one' } }, { type: 'span', props: { children: 'two' } },
      ] } },
    });
    assert.equal(ctx.result.missing, undefined);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read(out, 'bundle.js.map'));
      const decoded = decodeSourceMapV3(map);
      const idx = map.sources.findIndex(file => file.endsWith('/main.tsx'));
      assert.notEqual(idx, -1);
      assert.equal(map.sourcesContent[idx], source);
      const generated = script.split('\n');
      for (const marker of ['generic', 'ordinary', 'optional', 'missing', 'called', 'nested', 'styled', 'fragment']) {
        const line = source.split('\n').findIndex(text => text.startsWith(`const ${marker} =`));
        assert.ok(line >= 0);
        const col = source.split('\n')[line].indexOf(marker);
        assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === line && m.origCol === col &&
          (generated[m.genLine] || '').includes(marker) && (!flags.includes('--minify') || m.name === marker)),
        `missing exact ${marker} source mapping for ${flags}`);
      }
    }
  }
});

test('TSX source maps retain original columns after closing tag whitespace', t => {
  const original = `const view = <div>
  <span>ok</ span>
</
 div>;
const after = 'AFTER_TSX';
globalThis.result = [view, after];
`;
  const { dir } = makeProject(t, {
    'main.tsx': original,
    'node_modules/react/package.json': JSON.stringify({ exports: { './jsx-runtime': './jsx-runtime.js' } }),
    'node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }',
  });
  for (const flags of [['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', flags);
    const out = join(dir, 'dist');
    const script = read(out, 'bundle.js');
    const map = JSON.parse(read(out, 'bundle.js.map'));
    const decoded = decodeSourceMapV3(map);
    const idx = map.sources.findIndex(file => file.endsWith('/main.tsx'));
    const generated = script.split('\n');
    const originalLines = original.split('\n');
    const line = originalLines.findIndex(text => text.includes('AFTER_TSX'));
    const variable = originalLines[line].indexOf('after');
    assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === line && m.origCol === variable &&
      (!flags.includes('--minify') || m.name === 'after') &&
      (generated[m.genLine] || '').includes('AFTER_TSX')),
    `missing exact after source column ${variable} for ${flags}`);
    if (!flags.includes('--minify')) {
      const col = originalLines[line].indexOf("'AFTER_TSX'");
      assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === line && m.origCol === col &&
        (generated[m.genLine] || '').includes('AFTER_TSX')), `missing exact AFTER_TSX source column ${col}`);
    }
    const ctx = {};
    runInNewContext(script, ctx);
    assert.equal(ctx.result[1], 'AFTER_TSX');
  }
});

test('opening JSX whitespace builds in TSX, JSX and automatically or explicitly JSX-enabled .js', t => {
  const exact = 'const Component=()=>null; globalThis.result=<div>< Component /></div>;';
  const contents = `const Component = () => null;
const ui = { Icon: () => null };
const StyledLinkIconContainer = () => null;
const view = < div className="outer">< Component />< ui.Icon />< span>text</ span></ div>;
const fragment = < >< Component /></ >;
const styled = < StyledLinkIconContainer value="downstream" />;
globalThis.result = [view, fragment, 1 < 2, 2 < 1, styled];`;
  const { dir } = makeProject(t, {
    'exact.tsx': exact,
    'main.tsx': contents,
    'main.jsx': contents,
    'main.js': `import './dependency.js'; ${contents}`,
    'dependency.js': 'const Component = () => null; globalThis.dependency = < div>< Component /></ div>;',
    ...runtimeFiles,
  });
  const flags = [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']];
  for (const entry of ['exact.tsx', 'main.tsx', 'main.jsx', 'main.js']) {
    for (const loader of entry === 'main.js' ? [[], ['--loader:.js=jsx']] : [[]]) {
      for (const mode of flags) {
        runBuild(dir, entry, [...loader, ...mode]);
        const out = join(dir, 'dist');
        const ctx = evaluate(out);
        if (entry === 'exact.tsx') {
          assert.equal(ctx.result.type, 'div');
          assert.equal(typeof ctx.result.props.children.type, 'function');
          assert.equal(ctx.result.props.children.type(), null);
        } else {
          const [view, fragment, less, greater, styled] = ctx.result;
          assert.equal(view.type, 'div');
          assert.equal(view.props.className, 'outer');
          assert.deepEqual(Array.from(view.props.children, child => typeof child.type === 'function' ? 'function' : child.type),
            ['function', 'function', 'span']);
          assert.equal(view.props.children[2].props.children, 'text');
          assert.equal(fragment.type, 'fragment');
          assert.equal(fragment.props.children.type(), null);
          assert.deepEqual([less, greater], [true, false]);
          assert.equal(styled.type(), null);
          assert.equal(styled.props.value, 'downstream');
          if (entry === 'main.js') {
            assert.equal(ctx.dependency.type, 'div');
            assert.equal(ctx.dependency.props.children.type(), null);
          }
        }
        if (mode.includes('--sourcemap')) {
          const map = JSON.parse(read(out, 'bundle.js.map'));
          const idx = map.sources.findIndex(file => file.endsWith('/' + entry));
          assert.notEqual(idx, -1);
          assert.equal(map.sourcesContent[idx], entry === 'exact.tsx' ? exact : entry === 'main.js'
            ? `import './dependency.js'; ${contents}` : contents);
          if (entry === 'main.js') {
            const dependency = map.sources.findIndex(file => file.endsWith('/dependency.js'));
            assert.notEqual(dependency, -1);
          }
        }
      }
    }
  }
});

test('JSX child spreads build and evaluate in default, minified and mapped modes', t => {
  const contents = `const values = ['a', 'b'];
globalThis.result = <div>{...values}</div>;
const empty = [];
const ordinary = ['ordinary', 'array'];
const attrs = { title: 'spread', children: 'overridden' };
const iterable = { *[Symbol.iterator]() { yield 'i'; yield 'j'; } };
const mappedValues = ['mapped'];
const mixed = <div>before{...values}after{ordinary}</div>;
const adjacent = <div>{...values}{...empty}{...iterable}</div>;
const emptySpread = <div>{...empty}</div>;
const emptyLiteral = <div>{...[]}</div>;
const ordinaryChild = <div>{ordinary}</div>;
const ordinaryArray = <div>{['literal', 'array']}</div>;
const literal = <div>{'...values'}</div>;
const nested = <div><span>{...values}</span>{...['tail']}</div>;
const nestedMapped = <div>{...values.map(value => <span>{value}</span>)}</div>;
const attributes = <div {...attrs}>{...values}</div>;
const comments = <div>{/* lead */ ...values}</div>;
const sequence = <div>{...values, ['sequence']}</div>;
const conditional = <div>{...values.length ? values : []}</div>;
const conditionalChild = <div>{...values}{values.length && <span>conditional</span>}</div>;
const hidden = <div>{...values}{empty.length && <i/>}</div>;
const multiline = <div>
  { ...mappedValues }
</div>;
const after = 'AFTER_SPREAD';
globalThis.cases = { mixed, adjacent, emptySpread, emptyLiteral, ordinaryChild, ordinaryArray, literal,
  nested, nestedMapped, attributes, comments, sequence, conditional, conditionalChild, hidden, multiline, after };`;
  const { dir } = makeProject(t, {
    'main.tsx': contents,
    ...runtimeFiles,
    'node_modules/react/jsx-runtime.js': `
      export function jsx(type, props) { return { type, props, method: 'jsx' }; }
      export function jsxs(type, props) { return { type, props, method: 'jsxs' }; }
      export const Fragment = 'fragment';`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', flags);
    const out = join(dir, 'dist');
    const script = read(out, 'bundle.js');
    const ctx = evaluate(out);
    const single = { type: 'div', props: { children: ['a', 'b'] }, method: 'jsxs' };
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), single);
    const cases = JSON.parse(JSON.stringify(ctx.cases));
    assert.deepEqual(cases.mixed, { type: 'div', props: {
      children: ['before', 'a', 'b', 'after', ['ordinary', 'array']],
    }, method: 'jsxs' });
    assert.deepEqual(cases.adjacent.props.children, ['a', 'b', 'i', 'j']);
    assert.deepEqual(cases.emptySpread, { type: 'div', props: { children: [] }, method: 'jsxs' });
    assert.deepEqual(cases.emptyLiteral, cases.emptySpread);
    assert.deepEqual(cases.ordinaryChild, { type: 'div', props: { children: ['ordinary', 'array'] }, method: 'jsx' });
    assert.deepEqual(cases.ordinaryArray, { type: 'div', props: { children: ['literal', 'array'] }, method: 'jsx' });
    assert.deepEqual(cases.literal, { type: 'div', props: { children: '...values' }, method: 'jsx' });
    assert.deepEqual(cases.nested, { type: 'div', props: { children: [
      { type: 'span', props: { children: ['a', 'b'] }, method: 'jsxs' }, 'tail',
    ] }, method: 'jsxs' });
    assert.deepEqual(cases.nestedMapped.props.children, [
      { type: 'span', props: { children: 'a' }, method: 'jsx' },
      { type: 'span', props: { children: 'b' }, method: 'jsx' },
    ]);
    assert.deepEqual(cases.attributes, { type: 'div', props: { title: 'spread', children: ['a', 'b'] }, method: 'jsxs' });
    assert.deepEqual(cases.comments, single);
    assert.deepEqual(cases.sequence.props.children, ['sequence']);
    assert.deepEqual(cases.conditional.props.children, ['a', 'b']);
    assert.deepEqual(cases.conditionalChild.props.children, [
      'a', 'b', { type: 'span', props: { children: 'conditional' }, method: 'jsx' },
    ]);
    assert.deepEqual(cases.hidden.props.children, ['a', 'b', 0]);
    assert.deepEqual(cases.multiline, { type: 'div', props: { children: ['mapped'] }, method: 'jsxs' });
    assert.equal(cases.after, 'AFTER_SPREAD');
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read(out, 'bundle.js.map'));
      const decoded = decodeSourceMapV3(map);
      const idx = map.sources.findIndex(file => file.endsWith('/main.tsx'));
      assert.notEqual(idx, -1);
      assert.equal(map.sourcesContent[idx], contents);
      const generated = script.split('\n');
      const original = contents.split('\n');
      const spreadLine = original.findIndex(line => line.includes('...mappedValues'));
      const spreadCol = original[spreadLine].indexOf('mappedValues');
      assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === spreadLine &&
        (flags.includes('--minify') ? m.name === 'mappedValues' : m.origCol === spreadCol) &&
        (generated[m.genLine] || '').includes(flags.includes('--minify') ? 'mapped' : 'mappedValues')),
      `missing mapped spread expression for ${flags}: ${JSON.stringify(decoded.filter(m => m.srcIdx === idx && m.origLine === spreadLine))}`);
      const afterLine = original.findIndex(line => line.includes('AFTER_SPREAD'));
      const afterCol = original[afterLine].indexOf('after');
      assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === afterLine && m.origCol === afterCol &&
        (generated[m.genLine] || '').includes('AFTER_SPREAD')), `missing after spread mapping for ${flags}`);
    }
  }
});

test('JSX child spread fixture evaluates to real React children in every build mode', t => {
  const contents = `const values = ['a', 'b'];
globalThis.result = <div>{...values}</div>;`;
  const { dir } = makeProject(t, { 'main.tsx': contents });
  const require = createRequire(import.meta.url);
  const React = require('react');
  const flags = ['--external', 'react=commonjs:react', '--external', 'react/jsx-runtime=commonjs:react/jsx-runtime'];
  for (const mode of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', [...flags, ...mode]);
    const ctx = evaluate(join(dir, 'dist'), { require });
    assert.equal(React.isValidElement(ctx.result), true);
    assert.equal(ctx.result.type, 'div');
    assert.deepEqual(Array.from(ctx.result.props.children), ['a', 'b']);
  }
});

test('classic JSX child spreads pass individual children to the factory', t => {
  const contents = `/** @jsx h */
function h(type, props, ...children) { return { type, props, children }; }
const values = ['a', 'b'];
const ordinary = ['nested', 'array'];
const attrs = { title: 'spread' };
globalThis.result = [
  <div>{...values}</div>,
  <div>before{...values}after{ordinary}</div>,
  <div>{...[]}</div>,
  <div {...attrs}>{...values}</div>,
  <div>{ordinary}</div>,
];`;
  const { dir } = makeProject(t, { 'main.tsx': contents });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', flags);
    const out = join(dir, 'dist');
    const ctx = evaluate(out);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), [
      { type: 'div', props: null, children: ['a', 'b'] },
      { type: 'div', props: null, children: ['before', 'a', 'b', 'after', ['nested', 'array']] },
      { type: 'div', props: null, children: [] },
      { type: 'div', props: { title: 'spread' }, children: ['a', 'b'] },
      { type: 'div', props: null, children: [['nested', 'array']] },
    ]);
  }
});

test('Solid JSX child spreads retain lazy iterable children', t => {
  const contents = `const values = ['a', 'b'];
const List = () => null;
globalThis.result = [
  <div>{...values}</div>,
  <List>{...values}</List>,
  <div>before{...values}after</div>,
  <List>before{...values}after</List>,
  <div>{...[]}</div>,
  <>{...values}</>,
  <div><span>{...values}</span></div>,
  <List>{values}</List>,
];`;
  const { dir } = makeProject(t, {
    'main.tsx': contents,
    'node_modules/solid-js/package.json': JSON.stringify({ exports: { './web': './web.js' } }),
    'node_modules/solid-js/web.js': `
      export function createDynamic(tag, props) { return () => ({ type: tag(), props }); }
      export function createComponent(type, props) { return { type, props }; }`,
  });
  function children(value) {
    if (typeof value === 'function') return children(value());
    if (Array.isArray(value)) return Array.from(value).flatMap(children);
    return [value];
  }
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', ['--jsx=solid', ...flags]);
    const out = join(dir, 'dist');
    const ctx = evaluate(out);
    const [single, component, mixed, mixedComponent, empty, fragment, nested, ordinary] = ctx.result;
    assert.equal(single.type, 'div');
    assert.deepEqual(children(single.props.children), ['a', 'b']);
    assert.equal(typeof component.type, 'function');
    assert.deepEqual(Array.from(component.props.children), ['a', 'b']);
    assert.deepEqual(children(mixed.props.children), ['before', 'a', 'b', 'after']);
    assert.deepEqual(Array.from(mixedComponent.props.children), ['before', 'a', 'b', 'after']);
    assert.deepEqual(children(empty.props.children), []);
    assert.deepEqual(children(fragment), ['a', 'b']);
    assert.equal(nested.props.children.type, 'span');
    assert.deepEqual(children(nested.props.children.props.children), ['a', 'b']);
    assert.deepEqual(Array.from(ordinary.props.children), ['a', 'b']);
  }
});

test('opening JSX whitespace preserves generic calls and multiline source columns', t => {
  const contents = `const Component = () => null;
const identity = < T,>(value: T): T => value;
const list = [1, 2];
const generic = list?.map?.< number >((value) => identity< number >(value));
const compare = 1 < 2 && list.length < 3;
const view = <
  div
    value={globalThis.marker}>
  <
    Component />
</ div>;
const after = 'AFTER_OPENING';
globalThis.result = [view, generic, compare, after];`;
  const { dir } = makeProject(t, {
    'main.tsx': contents,
    ...runtimeFiles,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.tsx', flags);
    const out = join(dir, 'dist');
    const script = read(out, 'bundle.js');
    const ctx = evaluate(out, { marker: 'MAPPED' });
    assert.equal(ctx.result[0].type, 'div');
    assert.equal(ctx.result[0].props.value, 'MAPPED');
    assert.equal(ctx.result[0].props.children.type(), null);
    assert.deepEqual(Array.from(ctx.result[1]), [1, 2]);
    assert.equal(ctx.result[2], true);
    assert.equal(ctx.result[3], 'AFTER_OPENING');
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(read(out, 'bundle.js.map'));
      const decoded = decodeSourceMapV3(map);
      const idx = map.sources.findIndex(file => file.endsWith('/main.tsx'));
      assert.notEqual(idx, -1);
      assert.equal(map.sourcesContent[idx], contents);
      const generated = script.split('\n');
      const original = contents.split('\n');
      for (const [text, name, emitted] of [
        ['globalThis.marker', 'marker', 'marker'],
        ['Component />', 'Component', flags.includes('--minify') ? null : 'Component'],
        ['AFTER_OPENING', 'after', 'AFTER_OPENING'],
      ]) {
        const line = original.findIndex(value => value.includes(text));
        const col = original[line].indexOf(name);
        if (flags.includes('--minify') && name === 'marker') {
          assert.ok(script.includes('marker'));
          continue;
        }
        const mappings = decoded.filter(m => m.srcIdx === idx && m.origLine === line);
        assert.ok(decoded.some(m => m.srcIdx === idx && m.origLine === line && m.origCol === col &&
          (!emitted || (generated[m.genLine] || '').includes(emitted)) &&
          (!flags.includes('--minify') || m.name === name)),
        `missing exact ${name} source column ${col} for ${flags}: ${JSON.stringify(mappings)}`);
      }
    }
  }
});
