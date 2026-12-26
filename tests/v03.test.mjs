import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));
const standaloneEnv = { PATH: '' };

function makeTempProject(t, files, prefix = 'vein-v03-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, files);
  return dir;
}

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

function runBuild(dir, entry, args = [], { expectSuccess = true } = {}) {
  const result = spawnSync(cli, ['build', join(dir, entry), ...args], {
    cwd: dir,
    env: standaloneEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (expectSuccess) {
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  return result;
}

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_MAP = new Map([...VLQ_CHARS].map((ch, i) => [ch, i]));

function decodeVlqSegment(segment) {
  const values = [];
  let i = 0;
  while (i < segment.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont) {
      assert.ok(i < segment.length, `Truncated VLQ segment: ${segment}`);
      const digit = VLQ_MAP.get(segment[i++]);
      assert.notEqual(digit, undefined, `Invalid Base64 VLQ char in: ${segment}`);
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const neg = (result & 1) === 1;
    const magnitude = result >> 1;
    values.push(neg ? -magnitude : magnitude);
  }
  return values;
}

function decodeMappings(mappings) {
  const decoded = [];
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;
  const lines = mappings.split(';');
  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine];
    if (!line) continue;
    let genCol = 0;
    for (const seg of line.split(',')) {
      if (!seg) continue;
      const fields = decodeVlqSegment(seg);
      assert.ok(
        fields.length === 1 || fields.length === 4 || fields.length === 5,
        `Unexpected VLQ field count ${fields.length} in "${seg}"`,
      );
      genCol += fields[0];
      if (fields.length >= 4) {
        srcIdx += fields[1];
        origLine += fields[2];
        origCol += fields[3];
        const entry = { genLine, genCol, srcIdx, origLine, origCol };
        if (fields.length === 5) {
          nameIdx += fields[4];
          entry.nameIdx = nameIdx;
        }
        decoded.push(entry);
      }
    }
  }
  return decoded;
}

function assertValidSourceMap(outDir, jsFile, mapFile, expectedMarkers = []) {
  const js = readFileSync(join(outDir, jsFile), 'utf8');
  assert.ok(
    js.includes(`//# sourceMappingURL=${mapFile}`),
    `Expected ${jsFile} to reference //# sourceMappingURL=${mapFile}`,
  );
  const map = JSON.parse(readFileSync(join(outDir, mapFile), 'utf8'));
  assert.equal(map.version, 3);
  assert.ok(Array.isArray(map.sources) && map.sources.length > 0, 'sources must be non-empty array');
  assert.ok(
    Array.isArray(map.sourcesContent) && map.sourcesContent.length === map.sources.length,
    'sourcesContent must match sources length',
  );
  assert.ok(Array.isArray(map.names), 'names must be an array');
  assert.equal(typeof map.mappings, 'string');
  assert.ok(map.mappings.length > 0, 'mappings must be non-empty');

  const decoded = decodeMappings(map.mappings);
  assert.ok(decoded.length > 0, 'decoded mappings must be non-empty');
  const genLines = js.split('\n');
  for (const m of decoded) {
    assert.ok(m.srcIdx >= 0 && m.srcIdx < map.sources.length, `Invalid srcIdx ${m.srcIdx}`);
    assert.ok(m.origLine >= 0, `Negative origLine ${m.origLine}`);
    assert.ok(m.genLine >= 0 && m.genLine < genLines.length, `Invalid genLine ${m.genLine}`);
    const content = map.sourcesContent[m.srcIdx];
    assert.equal(typeof content, 'string', `Missing sourcesContent for ${map.sources[m.srcIdx]}`);
    const origLines = content.split('\n');
    assert.ok(
      m.origLine < origLines.length,
      `origLine ${m.origLine} out of range for ${map.sources[m.srcIdx]} (${origLines.length} lines)`,
    );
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

function openSse(url) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];
  let closedError = null;
  let done = false;
  let resolveOpened;
  let rejectOpened;
  const opened = new Promise((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });

  const pump = fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  }).then(async res => {
    resolveOpened({
      status: res.status,
      contentType: res.headers.get('content-type') || '',
    });
    if (res.status !== 200) {
      throw new Error(`Unexpected SSE status ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLines = block
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart());
        if (dataLines.length > 0) {
          const parsed = JSON.parse(dataLines.join('\n'));
          if (waiters.length > 0) waiters.shift().resolve(parsed);
          else events.push(parsed);
        }
      }
    }
    done = true;
    while (waiters.length > 0) waiters.shift().reject(new Error('SSE stream ended'));
  }).catch(err => {
    done = true;
    rejectOpened(err);
    if (err.name !== 'AbortError') {
      closedError = err;
      while (waiters.length > 0) waiters.shift().reject(err);
    }
  });

  function nextEvent(timeoutMs = 12_000) {
    if (events.length > 0) return Promise.resolve(events.shift());
    if (closedError) return Promise.reject(closedError);
    if (done) return Promise.reject(new Error('SSE stream already closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
      }, timeoutMs);
      const waiter = {
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      waiters.push(waiter);
    });
  }

  return {
    opened,
    nextEvent,
    close: async () => {
      controller.abort();
      await pump;
    },
  };
}

async function startDev(t, dir, entry, extraArgs = []) {
  const out = join(dir, 'out');
  const child = spawn(cli, ['dev', entry, '--outdir', out, '--port', '0', ...extraArgs], {
    cwd: dir,
    env: standaloneEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let stopped = false;
  const exited = once(child, 'exit').then(([code, signal]) => {
    stopped = true;
    return { code, signal };
  });

  async function stop() {
    if (stopped) return exited;
    child.kill('SIGTERM');
    const result = await Promise.race([
      exited,
      delay(3000).then(() => {
        if (!stopped) child.kill('SIGKILL');
        return 'timeout';
      }),
    ]);
    assert.notEqual(result, 'timeout', `vein dev did not stop\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.ok(
      (result.code === 0 && result.signal === null) || result.signal === 'SIGTERM',
      `Unexpected exit code=${result.code} signal=${result.signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
    return result;
  }

  t.after(async () => {
    if (!stopped) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(2000).then(() => { if (!stopped) child.kill('SIGKILL'); })]);
    }
  });

  const url = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`Timed out waiting for dev server\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (match && Number(match[1]) > 0) finish(resolve, match[0]);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => finish(reject, err));
    exited.then(({ code, signal }) => {
      finish(reject, new Error(`vein dev exited early (${code}/${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  return { out, url, stop };
}

test('CLI --version prints vein 0.6.0 with empty environment', () => {
  const result = spawnSync(cli, ['--version'], {
    env: standaloneEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout.trim(), 'vein 0.6.0');
});

test('scope hoisting flattens pure acyclic ESM while preserving bindings, shadows and properties', t => {
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
    'main.ts': `
      import { start } from './cycleA.ts';
      import { pureVal } from './pure.ts';
      const cjs = require('./legacy.cjs');
      globalThis.result = [start(), pureVal, cjs.greet('vein'), cjs.nested];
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
    assert.deepEqual(Array.from(ctx.result), ['AAB1', 7, 'hi:vein', 99]);
  }
});

test('dead-branch elimination folds NODE_ENV and skips dead require() calls', t => {
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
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

  // Default build without --sourcemap must NOT emit any .map file.
  const noMapOut = join(dir, 'nomap');
  runBuild(dir, 'main.ts', ['--outdir', noMapOut]);
  assert.equal(readdirSync(noMapOut).some(f => f.endsWith('.map')), false);
  assert.doesNotMatch(readFileSync(join(noMapOut, 'bundle.js'), 'utf8'), /sourceMappingURL=/);

  // Hoisted build with --sourcemap across .ts, .tsx, .js, .jsx.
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

  // Wrapped CJS build with --sourcemap.
  const wrappedOut = join(dir, 'wrapped');
  runBuild(dir, 'wrapped.js', ['--outdir', wrappedOut, '--sourcemap']);
  assertValidSourceMap(wrappedOut, 'bundle.js', 'bundle.js.map', [
    { file: 'cjs-helper.cjs', marker: 'SOURCE_MARKER_CJS' },
  ]);
  const wrappedCtx = {};
  runInNewContext(readFileSync(join(wrappedOut, 'bundle.js'), 'utf8'), wrappedCtx, { timeout: 3000 });
  assert.equal(wrappedCtx.result, 'SOURCE_MARKER_CJS');

  // Minified build with --sourcemap stays valid and runnable.
  const minOut = join(dir, 'min');
  runBuild(dir, 'main.ts', ['--outdir', minOut, '--minify', '--sourcemap']);
  assertValidSourceMap(minOut, 'bundle.js', 'bundle.js.map');
  const minCtx = {};
  runInNewContext(readFileSync(join(minOut, 'bundle.js'), 'utf8'), minCtx, { timeout: 3000 });
  assert.deepEqual(Array.from(minCtx.result), ['SOURCE_MARKER_TS', 'SOURCE_MARKER_JS', 'section', 'article']);
});

test('--html injects stylesheet only when CSS exists and preserves user template markup', t => {
  const dir = makeTempProject(t, {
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
  const dir = makeTempProject(t, {
    'template.html': '<!doctype html><html><head><title>Hashed</title></head><body><div id="app"></div></body></html>',
    'app.js': "import './app.css'; globalThis.value = 'hash_v1';",
    'app.css': 'body { color: #111111; }',
    'nocss.js': "globalThis.value = 'nocss';",
  });

  // Default without --hash emits no manifest.json.
  const unhashedOut = join(dir, 'unhashed');
  runBuild(dir, 'app.js', ['--outdir', unhashedOut]);
  assert.equal(existsSync(join(unhashedOut, 'manifest.json')), false);
  assert.equal(existsSync(join(unhashedOut, 'bundle.js')), true);
  assert.equal(existsSync(join(unhashedOut, 'bundle.css')), true);

  // Build with --hash --sourcemap --html.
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

  // Identical rebuild is deterministic.
  runBuild(dir, 'app.js', [
    '--outdir', hashedOut, '--hash', '--sourcemap', '--html', join(dir, 'template.html'),
  ]);
  const manifestRepeat = JSON.parse(readFileSync(join(hashedOut, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifestRepeat, manifest1);

  // Add unrelated user file, mutate JS and CSS, rebuild: stale hashed files removed, keep.txt preserved.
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

  // Without CSS, manifest omits bundle.css.
  const noCssHashed = join(dir, 'hashed-nocss');
  runBuild(dir, 'nocss.js', ['--outdir', noCssHashed, '--hash']);
  const noCssManifest = JSON.parse(readFileSync(join(noCssHashed, 'manifest.json'), 'utf8'));
  assert.match(noCssManifest['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  assert.equal('bundle.css' in noCssManifest, false);
  assert.equal('bundle.js.map' in noCssManifest, false);
});

test('vein dev serves SSE events, enforces Host/method checks and hot-swaps CSS without rewriting bundle.js', { timeout: 30_000 }, async t => {
  const dir = makeTempProject(t, {
    'main.ts': `
      import './style.css';
      import { label } from './part.ts';
      globalThis.result = label;
    `,
    'part.ts': `export const label = 'inc_v1';`,
    'style.css': 'body { color: red; }',
  });

  const dev = await startDev(t, dir, 'main.ts');

  // Security & method checks on /__vein/events.
  const forbidden = await httpRequest(dev.url + '__vein/events', {
    headers: { Host: 'evil.example' },
  });
  assert.equal(forbidden.status, 403);

  const methodNotAllowed = await httpRequest(dev.url + '__vein/events', { method: 'POST' });
  assert.equal(methodNotAllowed.status, 405);

  const headRes = await httpRequest(dev.url + '__vein/events', { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.match(headRes.headers['content-type'] || '', /text\/event-stream/i);

  // /__vein backward-compatible JSON includes cssOnly and rebuildMs.
  const jsonRes = await fetch(dev.url + '__vein');
  assert.equal(jsonRes.status, 200);
  const initialJson = await jsonRes.json();
  assert.equal(initialJson.error, null);
  assert.equal(typeof initialJson.cssOnly, 'boolean');
  assert.equal(typeof initialJson.rebuildMs, 'number');

  // Injected HTML uses EventSource('/__vein/events') with polling fallback and CSS swap.
  const html = await (await fetch(dev.url)).text();
  assert.match(html, /EventSource/);
  assert.match(html, /\/__vein\/events/);
  assert.match(html, /\/__vein['"`]/);
  assert.match(html, /cssOnly/);

  // Open SSE stream and receive initial event.
  const sse = openSse(dev.url + '__vein/events');
  t.after(() => sse.close());
  const opened = await sse.opened;
  assert.equal(opened.status, 200);
  assert.match(opened.contentType, /text\/event-stream/i);

  const initialEvent = await sse.nextEvent();
  assert.equal(initialEvent.version, initialJson.version);
  assert.equal(initialEvent.error, null);
  assert.equal(typeof initialEvent.rebuildMs, 'number');

  const jsPath = join(dev.out, 'bundle.js');
  const jsBefore = readFileSync(jsPath, 'utf8');
  const jsMtimeBefore = statSync(jsPath).mtimeMs;

  await delay(150);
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

  await delay(150);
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

test('vein dev supports --html, --sourcemap and incremental rebuilds skipping unchanged node_modules', { timeout: 30_000 }, async t => {
  const dir = makeTempProject(t, {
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

  const dev = await startDev(t, dir, 'main.ts', [
    '--html', join(dir, 'template.html'),
    '--sourcemap',
  ]);
  const html = await (await fetch(dev.url)).text();
  assert.ok(html.includes('<title>Dev Custom</title>'));
  assert.ok(html.includes('<div id="mount"></div>'));
  assert.match(html, /EventSource/);
  assert.match(html, /\/__vein\/events/);
  assert.match(html, /<script\b[^>]*defer[^>]*src="\.\/bundle\.js"[^>]*><\/script>/);

  const mapRes1 = await fetch(dev.url + 'bundle.js.map');
  assert.equal(mapRes1.status, 200);
  const map1 = await mapRes1.json();
  assert.equal(map1.version, 3);
  assert.ok(map1.sources.some(s => basename(s) === 'main.ts'));
  assert.ok(map1.sources.some(s => s.includes('unchanged-dep')));

  const sse = openSse(dev.url + '__vein/events');
  t.after(() => sse.close());
  const first = await sse.nextEvent();
  assert.equal(first.error, null);

  await delay(150);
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
