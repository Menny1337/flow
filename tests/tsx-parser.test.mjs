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

function read(out, file) {
  return readFileSync(join(out, file), 'utf8');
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
