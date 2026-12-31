import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

function automatic(runtime) {
  return `
    export const Fragment = '${runtime}-fragment';
    export function jsx(type, props, key) { return { runtime: '${runtime}', type, props, key }; }
    export const jsxs = jsx;`;
}

function packageFiles() {
  return {
    'node_modules/react/package.json': JSON.stringify({
      exports: { '.': './index.js', './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/react/index.js': `
      export const Fragment = 'react-fragment';
      export function createElement(type, props, ...children) {
        return { runtime: 'classic', type, props, children };
      }
      export default { Fragment, createElement };`,
    'node_modules/react/jsx-runtime.js': automatic('react'),
    'node_modules/@fluentui/react-jsx-runtime/package.json': JSON.stringify({
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/@fluentui/react-jsx-runtime/jsx-runtime.js': automatic('fluent'),
    'node_modules/configured/package.json': JSON.stringify({
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/configured/jsx-runtime.js': automatic('configured'),
    'node_modules/@emotion/react/package.json': JSON.stringify({ exports: { '.': './index.js' } }),
    'node_modules/@emotion/react/index.js': `
      export function jsx(type, props, ...children) {
        return { runtime: 'emotion', type, props, children };
      }`,
  };
}

function evaluate(script) {
  const ctx = {};
  runInNewContext(script, ctx, { timeout: 3000 });
  return ctx;
}

function assertMap(out, marker, file, flags = []) {
  const script = readFileSync(join(out, 'bundle.js'), 'utf8');
  assert.match(script, /\/\/# sourceMappingURL=bundle\.js\.map/);
  const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
  const decoded = decodeSourceMapV3(map);
  const idx = map.sources.findIndex(source => source.endsWith('/' + file));
  assert.notEqual(idx, -1);
  const generated = script.split('\n');
  const original = map.sourcesContent[idx].split('\n');
  assert.ok(decoded.some(m => m.srcIdx === idx && generated[m.genLine]?.includes(marker) &&
    original[m.origLine]?.includes(marker)), `missing ${marker} mapping in ${file} (${flags.join(' ')})`);
  return map;
}

test('per-file JSX pragmas select Fluent and Emotion without changing React defaults', t => {
  const { dir } = makeProject(t, {
    ...packageFiles(),
    'main.js': `
      import { plain } from './plain.jsx';
      import { fluent, after } from './fluent.tsx';
      import { emotion } from './emotion.tsx';
      import { classic } from './classic.jsx';
      import { aliased } from './aliased.jsx';
      globalThis.result = { plain, fluent, emotion, classic, aliased, after };`,
    'plain.jsx': 'export const plain = <div id="plain" />;',
    'fluent.tsx': `/** @jsxRuntime automatic */
      /** @jsxImportSource @fluentui/react-jsx-runtime */
      const fluentMarker = 'FLUENT_MAP';
      export const fluent = <>
        <div
          data-marker={fluentMarker} />
        <span />
      </>;
      export const after = 'AFTER_JSX';`,
    'emotion.tsx': `/** @jsx jsx */
      import { jsx } from '@emotion/react';
      const emotionMarker = 'EMOTION_MAP';
      export const emotion = <div css={{ color: 'red' }} data-marker={emotionMarker}><span>child</span></div>;`,
    'classic.jsx': `/** @jsxRuntime classic */
      import React from 'react';
      export const classic = <><div key="k" /></>;`,
    'aliased.jsx': `/** @jsx h */
      import { jsx as h } from '@emotion/react';
      export const aliased = <div><span /></div>;`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', flags);
    const out = join(dir, 'dist');
    const script = readFileSync(join(out, 'bundle.js'), 'utf8');
    const { result } = evaluate(script);
    assert.equal(result.plain.runtime, 'react');
    assert.equal(result.plain.type, 'div');
    assert.equal(result.fluent.runtime, 'fluent');
    assert.equal(result.after, 'AFTER_JSX');
    assert.equal(result.fluent.type, 'fluent-fragment');
    assert.equal(result.fluent.props.children[0].props['data-marker'], 'FLUENT_MAP');
    assert.equal(result.fluent.props.children[1].runtime, 'fluent');
    assert.equal(result.emotion.runtime, 'emotion');
    assert.equal(result.emotion.props.css.color, 'red');
    assert.equal(result.emotion.props['data-marker'], 'EMOTION_MAP');
    assert.equal(result.emotion.children[0].runtime, 'emotion');
    assert.equal(result.emotion.children[0].type, 'span');
    assert.equal(result.classic.runtime, 'classic');
    assert.equal(result.classic.type, 'react-fragment');
    assert.equal(result.classic.children[0].props.key, 'k');
    assert.equal(result.aliased.runtime, 'emotion');
    assert.equal(result.aliased.children[0].runtime, 'emotion');
    if (flags.includes('--sourcemap')) {
      const map = assertMap(out, 'FLUENT_MAP', 'fluent.tsx', flags);
      assertMap(out, 'AFTER_JSX', 'fluent.tsx', flags);
      assertMap(out, 'EMOTION_MAP', 'emotion.tsx', flags);
      if (!flags.includes('--minify')) assertMap(out, 'fluentMarker', 'fluent.tsx', flags);
      assert.ok(map.sources.some(source => source.endsWith('/@fluentui/react-jsx-runtime/jsx-runtime.js')));
      assert.ok(map.sources.some(source => source.endsWith('/@emotion/react/index.js')));
    }
  }
});

test('project JSX import source applies in build and dev without overriding per-file pragmas', async t => {
  const { dir, startDev } = makeProject(t, {
    ...packageFiles(),
    'main.js': `import { plain } from './plain.jsx';
      import { fluent } from './fluent.jsx';
      import { emotion } from './emotion.jsx';
      globalThis.result = { plain, fluent, emotion };`,
    'plain.jsx': 'export const plain = <div id="plain" />;',
    'fluent.jsx': `/** @jsxImportSource @fluentui/react-jsx-runtime */
      export const fluent = <div id="fluent" />;`,
    'emotion.jsx': `/** @jsx jsx */
      import { jsx } from '@emotion/react';
      export const emotion = <div css={{ color: 'blue' }} />;`,
  });
  const flags = ['--jsx-import-source', 'configured'];
  const check = (script, plain = 'configured', fluent = 'fluent') => {
    const { result } = evaluate(script);
    assert.equal(result.plain.runtime, plain);
    assert.equal(result.fluent.runtime, fluent);
    assert.equal(result.emotion.runtime, 'emotion');
    assert.equal(result.emotion.props.css.color, 'blue');
  };
  for (const option of [flags, ['--jsx-import-source=configured']]) {
    for (const mode of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
      runBuild(dir, 'main.js', [...option, ...mode]);
      const out = join(dir, 'dist');
      check(readFileSync(join(out, 'bundle.js'), 'utf8'));
      if (mode.includes('--sourcemap')) {
        const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
        assert.ok(map.sources.some(source => source.endsWith('/configured/jsx-runtime.js')));
      }
    }
  }
  const dev = await startDev('main.js', [...flags, '--sourcemap']);
  const events = dev.events();
  assert.equal((await events.nextEvent()).error, null);
  check(await (await fetch(dev.url + 'bundle.js')).text());
  assert.ok(JSON.parse(await (await fetch(dev.url + 'bundle.js.map')).text()).sources.some(
    source => source.endsWith('/configured/jsx-runtime.js'),
  ));
  await dev.edit('plain.jsx', `/** @jsx jsx */
    import { jsx } from '@emotion/react';
    export const plain = <div css={{ color: 'green' }} />;`);
  assert.equal((await events.nextEvent()).error, null);
  const updated = evaluate(await (await fetch(dev.url + 'bundle.js')).text()).result;
  assert.equal(updated.plain.runtime, 'emotion');
  assert.equal(updated.plain.props.css.color, 'green');
  assert.equal(updated.fluent.runtime, 'fluent');
});

test('compact JSX shares a custom runtime lazily and keeps local require bindings', t => {
  const { dir } = makeProject(t, {
    'main.jsx': `/** @jsxImportSource configured */
      export function render() { return [<a />, <b />, <c />]; }
      globalThis.render = render;`,
    'shadow.jsx': `/** @jsxImportSource configured */
      export function local(require) { return [<d />, <e />, <f />]; }
      globalThis.local = local;`,
    'node_modules/configured/package.json': JSON.stringify({
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/configured/jsx-runtime.js': `
      globalThis.runtimeLoads = (globalThis.runtimeLoads || 0) + 1;
      export const jsx = type => 'configured:' + type;`,
  });
  runBuild(dir, 'main.jsx', ['--minify']);
  const script = readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8');
  assert.equal(script.match(/require\(0\)/g)?.length, 1);
  assert.doesNotMatch(script, /configured\/jsx-runtime/);
  const ctx = evaluate(script);
  assert.equal(ctx.runtimeLoads, undefined);
  assert.deepEqual(Array.from(ctx.render()), ['configured:a', 'configured:b', 'configured:c']);
  assert.equal(ctx.runtimeLoads, 1);
  runBuild(dir, 'shadow.jsx', ['--minify']);
  const shadow = evaluate(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'));
  assert.deepEqual(Array.from(shadow.local(() => ({ jsx: type => 'local:' + type }))),
    ['local:d', 'local:e', 'local:f']);
  assert.equal(shadow.runtimeLoads, undefined);
});

test('project JSX import source reaches worker entries', t => {
  const { dir } = makeProject(t, {
    'main.js': 'globalThis.main = true;',
    'worker.jsx': 'globalThis.worker = <div id="worker" />;',
    'node_modules/configured/package.json': JSON.stringify({
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/configured/jsx-runtime.js': automatic('configured'),
  });
  runBuild(dir, 'main.js', ['--worker', 'job.js=worker.jsx', '--jsx-import-source', 'configured']);
  const out = join(dir, 'dist');
  assert.equal(evaluate(readFileSync(join(out, 'bundle.js'), 'utf8')).main, true);
  const worker = evaluate(readFileSync(join(out, 'job.js'), 'utf8')).worker;
  assert.equal(worker.runtime, 'configured');
  assert.equal(worker.type, 'div');
});
