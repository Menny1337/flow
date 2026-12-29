import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
