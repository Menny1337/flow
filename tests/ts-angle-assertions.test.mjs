import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const modes = [
  ['default', []],
  ['minified', ['--minify']],
  ['mapped', ['--sourcemap']],
  ['minified-mapped', ['--minify', '--sourcemap']],
];

function build(t, files, entry, check) {
  const { dir } = makeProject(t, files);
  for (const [name, flags] of modes) {
    const out = join(dir, name);
    runBuild(dir, entry, ['--outdir', out, ...flags]);
    const script = join(out, 'bundle.js');
    const syntax = spawnSync(process.execPath, ['--check', script], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    const code = readFileSync(script, 'utf8');
    const context = {};
    runInNewContext(code, context, { timeout: 3000 });
    const map = flags.includes('--sourcemap') && JSON.parse(readFileSync(`${script}.map`, 'utf8'));
    if (map) {
      const idx = map.sourcesContent.indexOf(files[entry]);
      assert.notEqual(idx, -1, name);
      assert.ok(decodeSourceMapV3(map).some(mapping => mapping.srcIdx === idx), name);
    }
    check({ name, flags, code, context, map });
  }
}

test('multiline async generic arrows retain parameter and body source locations', async t => {
  const source = [
    'const transform = async <',
    '  T extends number,',
    '  M extends object = { id: T },',
    '>(',
    '  values: M[],',
    '  enabled: boolean = false,',
    '): Promise<M[]> => {',
    '  if (!values.length) return [];',
    '  return values;',
    '};',
    'const plain = async (x: number) => x;',
    'const identity = <T,>(x: T) => x;',
    'const adjacent = async <T,',
    '  U = T> /* comment */ (input: T) => input;',
    'globalThis.result = Promise.all([transform([{ id: 1 }]), plain(identity(2)), adjacent(3)]);',
  ].join('\n');
  const results = [];
  build(t, { 'main.ts': source }, 'main.ts', ({ name, flags, context, map, code }) => {
    results.push(context.result);
    if (!map) return;
    const mappings = decodeSourceMapV3(map);
    for (const [line, token] of [[4, 'values'], [8, 'values'], [13, 'input']]) {
      const col = source.split('\n')[line].indexOf(token);
      assert.ok(mappings.some(m => m.origLine === line && m.origCol === col &&
        map.sourcesContent[m.srcIdx] === source && (flags.includes('--minify') ?
          m.name === token : code.split('\n')[m.genLine].startsWith(token, m.genCol))),
      `${name}: ${token} at ${line}:${col}`);
    }
  });
  for (const result of results) assert.deepEqual(structuredClone(await result), [[{ id: 1 }], 2, 3]);
});

test('multiline TypeScript angle assertions preserve object-expression grammar and source maps', t => {
  const source = [
    'type Item = { id: string; text: string };',
    "const source = [{ id: 'x' }];",
    'globalThis.result = source',
    '  .filter(item => !!item.id)',
    '  .map(',
    '    item =>',
    '      <Item>{',
    '        id: item.id,',
    '        text: item.id,',
    '      },',
    '  );',
  ].join('\n');
  build(t, { 'main.ts': source }, 'main.ts', ({ name, flags, code, context, map }) => {
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [{ id: 'x', text: 'x' }], name);
    assert.match(code, /=>\s*\(\s*\{/, name);
    assert.match(code, /}\s*\)\s*,/, name);
    assert.doesNotMatch(code, /<Item>/, name);
    if (map) {
      const idx = map.sourcesContent.indexOf(source);
      const mappings = decodeSourceMapV3(map).filter(mapping => mapping.srcIdx === idx);
      const original = source.split('\n');
      const generated = code.split('\n');
      const tokens = flags.includes('--minify')
        ? [[7, 'item', true], [8, 'item', true]]
        : [[7, 'id', false], [7, 'item', true], [8, 'text', false], [8, 'item', true]];
      for (const [line, token, last] of tokens) {
        const col = last ? original[line].lastIndexOf(token) : original[line].indexOf(token);
        assert.ok(mappings.some(mapping => mapping.origLine === line && mapping.origCol === col &&
          (flags.includes('--minify') ? mapping.name === token : (generated[mapping.genLine] || '').includes(token))),
        `${name}: missing ${token} at ${line}:${col}: ${JSON.stringify(mappings.filter(mapping => mapping.origLine === line))}`);
      }
    }
  });
});

test('nested TypeScript angle assertions preserve chained calls, trailing commas and ordinary blocks', t => {
  const source = [
    'type Item = { id: string; text: string };',
    'type Box<T> = { value: T };',
    "const source = [{ id: 'x' }, { id: 'y' }];",
    'const nested = source',
    '  .filter(item => !!item.id)',
    '  .map<Box<Item>>(',
    '    item =>',
    '      <Box<Array<Item>>>{',
    '        value: <Array<Item>>[',
    '          <Item>{ id: item.id, text: item.id, },',
    "          <Item><Item>{ id: item.id, text: item.id + '!', },",
    '        ],',
    '      },',
    '  )',
    '  .map(box => box.value);',
    'const chained = source.map(item => <Item>{',
    '  id: item.id,',
    '  text: item.id,',
    '}.id).join(",");',
    'const block = source.map(item => {',
    '  const result = <Item>{ id: item.id, text: item.id, };',
    '  return result;',
    '});',
    'const multiline = source.map(item => <Box<',
    '  Array<Item>',
    '>>{ value: <Item>{ id: item.id, text: item.id, }, }).map(box => box.value);',
    '<Item>{ id: "statement", text: "expression" };',
    'if (true) <Item>{ id: "control", text: "expression" };',
    'if (false) {} <Item>{ id: "after-block", text: "expression" };',
    'globalThis.result = [nested, chained, block, multiline];',
  ].join('\n');
  build(t, { 'main.ts': source }, 'main.ts', ({ name, code, context }) => {
    assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [
      [[{ id: 'x', text: 'x' }, { id: 'x', text: 'x!' }], [{ id: 'y', text: 'y' }, { id: 'y', text: 'y!' }]],
      'x,y',
      [{ id: 'x', text: 'x' }, { id: 'y', text: 'y' }],
      [{ id: 'x', text: 'x' }, { id: 'y', text: 'y' }],
    ], name);
    assert.doesNotMatch(code, /<Item>|<Box|<Array/, name);
  });
});

test('ordinary TSX generic calls and JSX remain distinct from TypeScript angle assertions', t => {
  const source = [
    'const Component = (props: { value: string }) => props.value;',
    'const identity = <T,>(value: T): T => value;',
    "const value = identity<string>('ok');",
    'globalThis.result = [<Component value={value} />, 1 < 2, 2 > 1,',
    "  identity<{ value: string }>({ value: 'typed' })];",
  ].join('\n');
  const files = {
    'main.tsx': source,
    'node_modules/react/package.json': JSON.stringify({ exports: { './jsx-runtime': './jsx-runtime.js' } }),
    'node_modules/react/jsx-runtime.js': 'export function jsx(type, props) { return { type, props }; }',
  };
  build(t, files, 'main.tsx', ({ name, context }) => {
    const [element, less, greater, typed] = context.result;
    assert.equal(element.type(element.props), 'ok', name);
    assert.equal(less, true, name);
    assert.equal(greater, true, name);
    assert.equal(typed.value, 'typed', name);
  });
});
