import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { basename, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild, writeFiles } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

function assertValidSourceMap(outDir, jsFile, mapFile, expectedMarkers = []) {
  const js = readFileSync(join(outDir, jsFile), 'utf8');
  assert.ok(
    js.includes(`//# sourceMappingURL=${mapFile}`),
    `Expected ${jsFile} to reference //# sourceMappingURL=${mapFile}`,
  );
  const map = JSON.parse(readFileSync(join(outDir, mapFile), 'utf8'));
  const decoded = decodeSourceMapV3(map);
  assert.ok(decoded.length > 0, 'decoded mappings must be non-empty');
  const genLines = js.split('\n');
  for (const m of decoded) {
    assert.ok(m.genLine >= 0 && m.genLine < genLines.length, `Invalid genLine ${m.genLine}`);
  }

  for (const { file, marker } of expectedMarkers) {
    const srcIdx = map.sources.findIndex(s => basename(s) === file);
    assert.notEqual(srcIdx, -1, `Expected ${file} in sources: ${JSON.stringify(map.sources)}`);
    const origLines = map.sourcesContent[srcIdx].split('\n');
    const hit = decoded.some(m =>
      m.srcIdx === srcIdx &&
      (genLines[m.genLine] || '').includes(marker) &&
      (origLines[m.origLine] || '').includes(marker),
    );
    assert.ok(hit, `Expected a VLQ mapping tying "${marker}" in ${file} to its emitted line`);
  }
  return { map, decoded };
}

function httpRequest(url, { method = 'GET', headers = {} } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('scope hoisting flattens pure acyclic ESM while preserving bindings, shadows and properties', t => {
  const { dir } = makeProject(t, {
    'main.ts': `
      import { x as ax, readA } from './a.ts';
      import { x as bx, readB } from './b.ts';
      import snapDefault, { liveAlias, count, inc } from './reexport.ts';
      const before = { snapDefault, liveAlias, count };
      inc();
      const after = { snapDefault, liveAlias, count };
      globalThis.result = {
        a: readA(),
        b: readB('inner'),
        ax,
        bx,
        before,
        after,
      };
    `,
    'a.ts': `
      export const x = 'fromA';
      const obj = { x: 'propA' };
      export function readA() {
        return { shorthand: { x }, prop: obj.x, arr: [x] };
      }
    `,
    'b.ts': `
      export const x = 'fromB';
      export function readB(x: string) {
        return { shadow: x, outer: readOuter() };
      }
      function readOuter() { return x; }
    `,
    'counter.ts': `
      export let count = 1;
      export default count;
      export function inc() { count += 4; }
    `,
    'reexport.ts': `
      export { default, count, count as liveAlias, inc } from './counter.ts';
    `,
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'main.ts', ['--outdir', out, ...flags]);
    const script = readFileSync(join(out, 'bundle.js'), 'utf8');
    if (flags.length === 0) {
      assert.doesNotMatch(
        script,
        /function\s*\(\s*module\s*,\s*exports\s*,\s*require\s*\)/,
        'Expected pure acyclic ESM bundle to be scope-hoisted without module factory wrappers',
      );
    }
    const ctx = {};
    runInNewContext(script, ctx, { timeout: 3000 });
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), {
      a: { shorthand: { x: 'fromA' }, prop: 'propA', arr: ['fromA'] },
      b: { shadow: 'inner', outer: 'fromB' },
      ax: 'fromA',
      bx: 'fromB',
      before: { snapDefault: 1, liveAlias: 1, count: 1 },
      after: { snapDefault: 1, liveAlias: 5, count: 5 },
    });
  }
});

test('hoisting resolves aliases through overlapping star re-exports', t => {
  const { dir } = makeProject(t, {
    'main.js': `import { shared, other as renamed } from './index.js'; globalThis.result = shared + renamed;`,
    'index.js': `export * from './left.js'; export * from './right.js';`,
    'left.js': `export * from './shared.js';`,
    'right.js': `export * from './shared.js'; export * from './other.js';`,
    'shared.js': `export const shared = 10;`,
    'other.js': `import { shared as local } from './shared.js'; export { local as other };`,
  });
  for (const args of [[], ['--minify']]) {
    runBuild(dir, 'main.js', args);
    const script = readFileSync(join(dir, 'dist/bundle.js'), 'utf8');
    assert.doesNotMatch(script, /function\(module, exports, require\)/);
    const context = {};
    runInNewContext(script, context, { timeout: 1000 });
    assert.equal(context.result, 20);
  }
});

test('cycles and CommonJS modules automatically fall back to wrappers', t => {
  const { dir } = makeProject(t, {
    'main.ts': `
      import { start } from './cycleA.ts';
      import { pureVal } from './pure.ts';
      const cjs = require('./legacy.cjs');
      globalThis.result = [start(), pureVal, cjs.greet('flow'), cjs.nested];
    `,
    'pure.ts': 'export const pureVal = 7;',
    'cycleA.ts': `
      import { getB, bumpB } from './cycleB.ts';
      export let a = 'A';
      export function start() { bumpB(); return a + getB(); }
    `,
    'cycleB.ts': `
      import { a } from './cycleA.ts';
      let b = 'B0';
      export function bumpB() { b = 'B1'; }
      export function getB() { return a + b; }
    `,
    'legacy.cjs': `
      const helper = require('./helper.cjs');
      exports.greet = name => 'hi:' + name;
      exports.nested = helper.value;
    `,
    'helper.cjs': 'module.exports = { value: 99 };',
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'main.ts', ['--outdir', out, ...flags]);
    const script = readFileSync(join(out, 'bundle.js'), 'utf8');
    const ctx = {};
    runInNewContext(script, ctx, { timeout: 3000 });
    assert.deepEqual(Array.from(ctx.result), ['AAB1', 7, 'hi:flow', 99]);
  }
});

test('dead-branch elimination folds NODE_ENV and skips dead require() calls', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      let branch = 'unset';
      if (false) {
        require('./never-exists.cjs');
        branch = 'false-branch';
      }
      if (process.env.NODE_ENV === 'production') {
        branch = 'prod';
        if (process.env.NODE_ENV === 'development') {
          require('./does-not-exist-dev.cjs');
        }
        if (process.env.NODE_ENV !== 'production') {
          require('./also-missing.cjs');
        }
      } else {
        branch = 'dev';
        if (process.env.NODE_ENV === 'production') {
          require('./prod-only-missing.cjs');
        }
      }
      const ternA = 'production' !== 'production' ? require('./ternary-missing.cjs') : 'tern-ok';
      const ternB = process.env.NODE_ENV === 'production' ? 'env-prod' : 'env-dev';
      globalThis.result = { branch, ternA, ternB, env: process.env.NODE_ENV };
    `,
  });

  const devOut = join(dir, 'dev');
  runBuild(dir, 'main.js', ['--outdir', devOut]);
  const devScript = readFileSync(join(devOut, 'bundle.js'), 'utf8');
  assert.doesNotMatch(devScript, /never-exists\.cjs/);
  assert.doesNotMatch(devScript, /prod-only-missing\.cjs/);
  assert.doesNotMatch(devScript, /ternary-missing\.cjs/);
  const devCtx = {};
  runInNewContext(devScript, devCtx, { timeout: 3000 });
  assert.deepEqual(JSON.parse(JSON.stringify(devCtx.result)), {
    branch: 'dev',
    ternA: 'tern-ok',
    ternB: 'env-dev',
    env: 'development',
  });

  const prodOut = join(dir, 'prod');
  runBuild(dir, 'main.js', ['--outdir', prodOut, '--minify']);
  const prodScript = readFileSync(join(prodOut, 'bundle.js'), 'utf8');
  for (const dead of [
    'never-exists.cjs',
    'does-not-exist-dev.cjs',
    'also-missing.cjs',
    'ternary-missing.cjs',
  ]) {
    assert.ok(!prodScript.includes(dead), `Dead require "${dead}" leaked into prod bundle`);
  }
  const prodCtx = {};
  runInNewContext(prodScript, prodCtx, { timeout: 3000 });
  assert.deepEqual(JSON.parse(JSON.stringify(prodCtx.result)), {
    branch: 'prod',
    ternA: 'tern-ok',
    ternB: 'env-prod',
    env: 'production',
  });
});

test('tree shaking in --minify drops unused sideEffects:false exports and keeps side-effectful modules', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { used } from 'pure-pkg';
      import { keepImpure } from 'impure-pkg';
      globalThis.result = [
        used(),
        keepImpure(),
        !!globalThis.pureUnusedSideEffect,
        !!globalThis.impureRan,
      ];
    `,
    'node_modules/pure-pkg/package.json': JSON.stringify({
      name: 'pure-pkg',
      main: './index.js',
      sideEffects: false,
    }),
    'node_modules/pure-pkg/index.js': `
      export { used } from './used.js';
      export { unused } from './unused.js';
    `,
    'node_modules/pure-pkg/used.js': `
      export function used() { return 'USED_SENTINEL'; }
      export function unusedSameFile() { return 'DROP_SAME_FILE_SENTINEL'; }
    `,
    'node_modules/pure-pkg/unused.js': `
      globalThis.pureUnusedSideEffect = true;
      export function unused() { return 'UNUSED_MODULE_SENTINEL'; }
    `,
    'node_modules/impure-pkg/package.json': JSON.stringify({
      name: 'impure-pkg',
      main: './index.js',
      sideEffects: true,
    }),
    'node_modules/impure-pkg/index.js': `
      export { keepImpure } from './keep.js';
      export { side } from './side.js';
    `,
    'node_modules/impure-pkg/keep.js': `
      export function keepImpure() { return 'IMPURE_KEEP_SENTINEL'; }
    `,
    'node_modules/impure-pkg/side.js': `
      globalThis.impureRan = true;
      export const side = 'IMPURE_SIDE_EXPORT';
    `,
  });

  const prodOut = join(dir, 'prod');
  runBuild(dir, 'main.js', ['--outdir', prodOut, '--minify']);
  const prodScript = readFileSync(join(prodOut, 'bundle.js'), 'utf8');
  assert.ok(prodScript.includes('USED_SENTINEL'));
  assert.ok(prodScript.includes('IMPURE_KEEP_SENTINEL'));
  assert.ok(!prodScript.includes('UNUSED_MODULE_SENTINEL'), 'Expected unreachable pure module to be shaken');
  assert.ok(!prodScript.includes('DROP_SAME_FILE_SENTINEL'), 'Expected unused pure export to be shaken');

  const ctx = {};
  runInNewContext(prodScript, ctx, { timeout: 3000 });
  assert.deepEqual(Array.from(ctx.result), ['USED_SENTINEL', 'IMPURE_KEEP_SENTINEL', false, true]);
});

test('--minify mangles local identifiers safely while preserving properties, shorthand, globals and eval', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      function computeValue(superDescriptiveParameterOne, anotherVerboseHelperValue) {
        const veryLongLocalAccumulatorName = superDescriptiveParameterOne + anotherVerboseHelperValue;
        const shorthandLocalIdentifier = veryLongLocalAccumulatorName * 2;
        const dynamicKeyName = 'computedProp';
        return {
          longObjectPropertyKey: veryLongLocalAccumulatorName,
          shorthandLocalIdentifier,
          [dynamicKeyName]: shorthandLocalIdentifier + 1,
        };
      }
      function withEval(localEvalTarget) {
        return eval('localEvalTarget + 5');
      }
      const record = computeValue(3, 4);
      globalThis.result = {
        keys: Object.keys(record).sort(),
        record,
        max: Math.max(record.longObjectPropertyKey, record.shorthandLocalIdentifier),
        evaluated: withEval(10),
        serialized: JSON.stringify(record.shorthandLocalIdentifier),
      };
    `,
  });

  const out = join(dir, 'prod');
  runBuild(dir, 'main.js', ['--outdir', out, '--minify']);
  const script = readFileSync(join(out, 'bundle.js'), 'utf8');
  assert.ok(!script.includes('veryLongLocalAccumulatorName'), 'Expected local variable to be mangled');
  assert.ok(!script.includes('superDescriptiveParameterOne'), 'Expected parameter to be mangled');
  assert.ok(!script.includes('anotherVerboseHelperValue'), 'Expected parameter to be mangled');
  assert.ok(script.includes('longObjectPropertyKey'), 'Expected object property key to be preserved');

  const ctx = {};
  runInNewContext(script, ctx, { timeout: 3000 });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), {
    keys: ['computedProp', 'longObjectPropertyKey', 'shorthandLocalIdentifier'],
    record: {
      longObjectPropertyKey: 7,
      shorthandLocalIdentifier: 14,
      computedProp: 15,
    },
    max: 14,
    evaluated: 15,
    serialized: '14',
  });
});

test('--sourcemap emits valid VLQ-decodable v3 maps for hoisted TS/TSX/JS/JSX and wrapped builds', t => {
  const { dir } = makeProject(t, {
    'main.ts': `
      import { tsMarker } from './util.ts';
      import { jsMarker } from './plain.js';
      import { renderTsx } from './comp.tsx';
      import { renderJsx } from './view.jsx';
      globalThis.result = [tsMarker(), jsMarker(), renderTsx().type, renderJsx().type];
    `,
    'util.ts': 'export function tsMarker(): string { return "SOURCE_MARKER_TS"; }',
    'plain.js': 'export function jsMarker() { return "SOURCE_MARKER_JS"; }',
    'comp.tsx': 'export function renderTsx() { return <section>SOURCE_MARKER_TSX</section>; }',
    'view.jsx': 'export function renderJsx() { return <article>SOURCE_MARKER_JSX</article>; }',
    'wrapped.js': `
      const helper = require('./cjs-helper.cjs');
      globalThis.result = helper.label();
    `,
    'cjs-helper.cjs': 'exports.label = function() { return "SOURCE_MARKER_CJS"; };',
    'node_modules/react/package.json': JSON.stringify({
      name: 'react',
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/react/jsx-runtime.js': `
      export const Fragment = Symbol('Fragment');
      export function jsx(type, props) { return { type, props }; }
      export const jsxs = jsx;
    `,
  });

  const noMapOut = join(dir, 'nomap');
  runBuild(dir, 'main.ts', ['--outdir', noMapOut]);
  assert.equal(readdirSync(noMapOut).some(f => f.endsWith('.map')), false);
  assert.doesNotMatch(readFileSync(join(noMapOut, 'bundle.js'), 'utf8'), /sourceMappingURL=/);

  const hoistedOut = join(dir, 'hoisted');
  runBuild(dir, 'main.ts', ['--outdir', hoistedOut, '--sourcemap']);
  assertValidSourceMap(hoistedOut, 'bundle.js', 'bundle.js.map', [
    { file: 'util.ts', marker: 'SOURCE_MARKER_TS' },
    { file: 'plain.js', marker: 'SOURCE_MARKER_JS' },
    { file: 'comp.tsx', marker: 'SOURCE_MARKER_TSX' },
    { file: 'view.jsx', marker: 'SOURCE_MARKER_JSX' },
  ]);
  const ctx = {};
  runInNewContext(readFileSync(join(hoistedOut, 'bundle.js'), 'utf8'), ctx, { timeout: 3000 });
  assert.deepEqual(Array.from(ctx.result), ['SOURCE_MARKER_TS', 'SOURCE_MARKER_JS', 'section', 'article']);

  const wrappedOut = join(dir, 'wrapped');
  runBuild(dir, 'wrapped.js', ['--outdir', wrappedOut, '--sourcemap']);
  assertValidSourceMap(wrappedOut, 'bundle.js', 'bundle.js.map', [
    { file: 'cjs-helper.cjs', marker: 'SOURCE_MARKER_CJS' },
  ]);
  const wrappedCtx = {};
  runInNewContext(readFileSync(join(wrappedOut, 'bundle.js'), 'utf8'), wrappedCtx, { timeout: 3000 });
  assert.equal(wrappedCtx.result, 'SOURCE_MARKER_CJS');

  const minOut = join(dir, 'min');
  runBuild(dir, 'main.ts', ['--outdir', minOut, '--minify', '--sourcemap']);
  assertValidSourceMap(minOut, 'bundle.js', 'bundle.js.map');
  const minCtx = {};
  runInNewContext(readFileSync(join(minOut, 'bundle.js'), 'utf8'), minCtx, { timeout: 3000 });
  assert.deepEqual(Array.from(minCtx.result), ['SOURCE_MARKER_TS', 'SOURCE_MARKER_JS', 'section', 'article']);
});

test('--html injects stylesheet only when CSS exists and preserves user template markup', t => {
  const { dir } = makeProject(t, {
    'template.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="theme-color" content="#123456">
    <title>Custom Template</title>
  </head>
  <body>
    <header>Keep Header</header>
    <div id="custom-mount"></div>
  </body>
</html>
`,
    'with-css.js': "import './app.css'; globalThis.ok = true;",
    'no-css.js': 'globalThis.ok = true;',
    'app.css': 'body { background: #fff; }',
  });

  const cssOut = join(dir, 'with-css');
  runBuild(dir, 'with-css.js', ['--outdir', cssOut, '--html', join(dir, 'template.html')]);
  const cssHtml = readFileSync(join(cssOut, 'index.html'), 'utf8');
  assert.ok(cssHtml.includes('<title>Custom Template</title>'));
  assert.ok(cssHtml.includes('<meta name="theme-color" content="#123456">'));
  assert.ok(cssHtml.includes('<header>Keep Header</header>'));
  assert.ok(cssHtml.includes('<div id="custom-mount"></div>'));
  assert.match(cssHtml, /<link\b[^>]*rel="stylesheet"[^>]*href="\.\/bundle\.css"[^>]*>/);
  assert.match(cssHtml, /<script\b[^>]*defer[^>]*src="\.\/bundle\.js"[^>]*><\/script>/);

  const noCssOut = join(dir, 'no-css');
  runBuild(dir, 'no-css.js', ['--outdir', noCssOut, '--html', join(dir, 'template.html')]);
  const noCssHtml = readFileSync(join(noCssOut, 'index.html'), 'utf8');
  assert.ok(noCssHtml.includes('<title>Custom Template</title>'));
  assert.ok(!noCssHtml.includes('bundle.css'), 'Did not expect stylesheet link when no CSS is emitted');
  assert.match(noCssHtml, /<script\b[^>]*defer[^>]*src="\.\/bundle\.js"[^>]*><\/script>/);

  const fallbackOut = join(dir, 'fallback');
  runBuild(dir, 'no-css.js', ['--outdir', fallbackOut]);
  const fallbackHtml = readFileSync(join(fallbackOut, 'index.html'), 'utf8');
  assert.match(fallbackHtml, /id="root"/);
  assert.match(fallbackHtml, /<script\b[^>]*src="(?:\.\/)?bundle\.js"/);
});

test('--hash emits deterministic 8-hex assets, manifest.json and cleans stale hashed files', t => {
  const { dir } = makeProject(t, {
    'template.html': '<!doctype html><html><head><title>Hashed</title></head><body><div id="app"></div></body></html>',
    'app.js': "import './app.css'; globalThis.value = 'hash_v1';",
    'app.css': 'body { color: #111111; }',
    'nocss.js': "globalThis.value = 'nocss';",
  });

  const unhashedOut = join(dir, 'unhashed');
  runBuild(dir, 'app.js', ['--outdir', unhashedOut]);
  assert.equal(existsSync(join(unhashedOut, 'manifest.json')), false);
  assert.equal(existsSync(join(unhashedOut, 'bundle.js')), true);
  assert.equal(existsSync(join(unhashedOut, 'bundle.css')), true);

  const hashedOut = join(dir, 'hashed');
  runBuild(dir, 'app.js', [
    '--outdir', hashedOut, '--hash', '--sourcemap', '--html', join(dir, 'template.html'),
  ]);
  const manifest1 = JSON.parse(readFileSync(join(hashedOut, 'manifest.json'), 'utf8'));
  assert.match(manifest1['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  assert.match(manifest1['bundle.css'], /^bundle\.[0-9a-f]{8}\.css$/);
  assert.match(manifest1['bundle.js.map'], /^bundle\.[0-9a-f]{8}\.js\.map$/);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.js'])), true);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.css'])), true);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.js.map'])), true);
  assert.equal(existsSync(join(hashedOut, 'bundle.js')), false);
  assert.equal(existsSync(join(hashedOut, 'bundle.css')), false);
  assert.equal(existsSync(join(hashedOut, 'bundle.js.map')), false);

  const html1 = readFileSync(join(hashedOut, 'index.html'), 'utf8');
  assert.ok(html1.includes(`href="./${manifest1['bundle.css']}"`));
  assert.ok(html1.includes(`src="./${manifest1['bundle.js']}"`));
  assertValidSourceMap(hashedOut, manifest1['bundle.js'], manifest1['bundle.js.map'], [
    { file: 'app.js', marker: 'hash_v1' },
  ]);

  runBuild(dir, 'app.js', [
    '--outdir', hashedOut, '--hash', '--sourcemap', '--html', join(dir, 'template.html'),
  ]);
  const manifestRepeat = JSON.parse(readFileSync(join(hashedOut, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifestRepeat, manifest1);

  writeFileSync(join(hashedOut, 'keep.txt'), 'preserve me');
  writeFiles(dir, {
    'app.js': "import './app.css'; globalThis.value = 'hash_v2';",
    'app.css': 'body { color: #999999; }',
  });
  runBuild(dir, 'app.js', [
    '--outdir', hashedOut, '--hash', '--sourcemap', '--html', join(dir, 'template.html'),
  ]);
  const manifest2 = JSON.parse(readFileSync(join(hashedOut, 'manifest.json'), 'utf8'));
  assert.notEqual(manifest2['bundle.js'], manifest1['bundle.js']);
  assert.notEqual(manifest2['bundle.css'], manifest1['bundle.css']);
  assert.notEqual(manifest2['bundle.js.map'], manifest1['bundle.js.map']);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.js'])), false);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.css'])), false);
  assert.equal(existsSync(join(hashedOut, manifest1['bundle.js.map'])), false);
  assert.equal(readFileSync(join(hashedOut, 'keep.txt'), 'utf8'), 'preserve me');

  const noCssHashed = join(dir, 'hashed-nocss');
  runBuild(dir, 'nocss.js', ['--outdir', noCssHashed, '--hash']);
  const noCssManifest = JSON.parse(readFileSync(join(noCssHashed, 'manifest.json'), 'utf8'));
  assert.match(noCssManifest['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  assert.equal('bundle.css' in noCssManifest, false);
  assert.equal('bundle.js.map' in noCssManifest, false);
});

test('flow dev serves SSE events, enforces Host/method checks and hot-swaps CSS without rewriting bundle.js', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'main.ts': `
      import './style.css';
      import { label } from './part.ts';
      globalThis.result = label;
    `,
    'part.ts': `export const label = 'inc_v1';`,
    'style.css': 'body { color: red; }',
  });

  const dev = await startDev('main.ts');

  const forbidden = await httpRequest(dev.url + '__flow/events', {
    headers: { Host: 'evil.example' },
  });
  assert.equal(forbidden.status, 403);

  const methodNotAllowed = await httpRequest(dev.url + '__flow/events', { method: 'POST' });
  assert.equal(methodNotAllowed.status, 405);

  const headRes = await httpRequest(dev.url + '__flow/events', { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.match(headRes.headers['content-type'] || '', /text\/event-stream/i);

  const jsonRes = await fetch(dev.url + '__flow');
  assert.equal(jsonRes.status, 200);
  const initialJson = await jsonRes.json();
  assert.equal(initialJson.error, null);
  assert.equal(typeof initialJson.cssOnly, 'boolean');
  assert.equal(typeof initialJson.rebuildMs, 'number');

  const html = await (await fetch(dev.url)).text();
  assert.match(html, /EventSource/);
  assert.match(html, /\/__flow\/events/);
  assert.match(html, /\/__flow['"`]/);
  assert.match(html, /cssOnly/);

  const sse = dev.events();

  const initialEvent = await sse.nextEvent();
  assert.equal(initialEvent.version, initialJson.version);
  assert.equal(initialEvent.error, null);
  assert.equal(typeof initialEvent.rebuildMs, 'number');

  const jsPath = join(dev.out, 'bundle.js');
  const jsBefore = readFileSync(jsPath, 'utf8');
  const jsMtimeBefore = statSync(jsPath).mtimeMs;

  writeFileSync(join(dir, 'style.css'), 'body { color: blue; }');
  const cssEvent = await sse.nextEvent();
  assert.notEqual(cssEvent.version, initialEvent.version);
  assert.equal(cssEvent.error, null);
  assert.equal(cssEvent.cssOnly, true);
  assert.equal(typeof cssEvent.rebuildMs, 'number');
  assert.ok(cssEvent.rebuildMs >= 0);

  const cssAfter = await (await fetch(dev.url + 'bundle.css')).text();
  assert.match(cssAfter, /blue/);
  assert.equal(readFileSync(jsPath, 'utf8'), jsBefore, 'CSS-only edit must not alter bundle.js');
  assert.equal(statSync(jsPath).mtimeMs, jsMtimeBefore, 'CSS-only edit must not rewrite bundle.js');

  writeFileSync(join(dir, 'part.ts'), `export const label = 'inc_v2';`);
  const jsEvent = await sse.nextEvent();
  assert.notEqual(jsEvent.version, cssEvent.version);
  assert.equal(jsEvent.error, null);
  assert.equal(jsEvent.cssOnly, false);
  assert.equal(typeof jsEvent.rebuildMs, 'number');
  assert.ok(jsEvent.rebuildMs >= 0);

  const jsAfter = await (await fetch(dev.url + 'bundle.js')).text();
  assert.match(jsAfter, /inc_v2/);

  await sse.close();
  await dev.stop();
});

test('flow dev supports --html, --sourcemap and incremental rebuilds skipping unchanged node_modules', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'template.html': '<!doctype html><html><head><title>Dev Custom</title></head><body><div id="mount"></div></body></html>',
    'main.ts': `
      import { depLabel } from 'unchanged-dep';
      globalThis.result = depLabel + ':DEV_MARKER_V1';
    `,
    'node_modules/unchanged-dep/package.json': JSON.stringify({
      name: 'unchanged-dep',
      main: './index.js',
    }),
    'node_modules/unchanged-dep/index.js': 'export const depLabel = "DEP_OK";',
  });

  const dev = await startDev('main.ts', [
    '--html', join(dir, 'template.html'),
    '--sourcemap',
  ]);
  const html = await (await fetch(dev.url)).text();
  assert.ok(html.includes('<title>Dev Custom</title>'));
  assert.ok(html.includes('<div id="mount"></div>'));
  assert.match(html, /EventSource/);
  assert.match(html, /\/__flow\/events/);
  assert.match(html, /<script\b[^>]*defer[^>]*src="\.\/bundle\.js"[^>]*><\/script>/);

  const mapRes1 = await fetch(dev.url + 'bundle.js.map');
  assert.equal(mapRes1.status, 200);
  const map1 = await mapRes1.json();
  assert.equal(map1.version, 3);
  assert.ok(map1.sources.some(s => basename(s) === 'main.ts'));
  assert.ok(map1.sources.some(s => s.includes('unchanged-dep')));

  const sse = dev.events();
  const first = await sse.nextEvent();
  assert.equal(first.error, null);

  writeFileSync(join(dir, 'main.ts'), `
    import { depLabel } from 'unchanged-dep';
    globalThis.result = depLabel + ':DEV_MARKER_V2';
  `);
  const second = await sse.nextEvent();
  assert.notEqual(second.version, first.version);
  assert.equal(second.error, null);
  assert.equal(second.cssOnly, false);

  const js2 = await (await fetch(dev.url + 'bundle.js')).text();
  assert.ok(js2.includes('DEP_OK'));
  assert.ok(js2.includes('DEV_MARKER_V2'));
  assertValidSourceMap(dev.out, 'bundle.js', 'bundle.js.map', [
    { file: 'main.ts', marker: 'DEV_MARKER_V2' },
  ]);

  await sse.close();
  await dev.stop();
});
