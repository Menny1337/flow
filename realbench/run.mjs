import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { verify } from './verify.mjs';

process.chdir(resolve(import.meta.dirname, '..'));
const smoke = process.argv[2] === '--smoke';
assert.equal(process.argv.length, smoke ? 3 : 2, 'Usage: node realbench/run.mjs [--smoke]');
const entry = resolve('examples/demo/main.tsx');
const demo = createRequire(entry);
const versions = { react: '19.3.1', 'react-dom': '19.3.1', scheduler: '0.28.0',
  esbuild: '0.28.2', rolldown: '1.6.0', '@rspack/core': '2.3.7' };
const modules = 'benchmarks/node_modules';
for (const [pkg, version] of Object.entries(versions)) {
  const file = ['react', 'react-dom', 'scheduler'].includes(pkg)
    ? demo.resolve(pkg + '/package.json') : join(modules, pkg, 'package.json');
  assert.equal(JSON.parse(readFileSync(file)).version, version, pkg);
}
const baseEnv = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' };
delete baseEnv.NODE_COMPILE_CACHE;
delete baseEnv.NODE_OPTIONS;
delete baseEnv.ESBUILD_BINARY_PATH;
const esbuildCLI = join(modules, '@esbuild', `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild');
const tools = smoke ? ['esbuild', 'rolldown', 'rspack'] : ['vein', 'esbuild', 'rolldown', 'rspack'];
if (!smoke) {
  const bytes = readFileSync('build/vein');
  assert(!bytes.includes('tools/transform.cjs'), 'Replace the v0.1 binary with the v0.4 release build');
  const veinVersion = spawnSync('./build/vein', ['--version'], { env: { PATH: '' }, encoding: 'utf8' });
  if (veinVersion.error) throw veinVersion.error;
  assert.equal(veinVersion.status, 0, veinVersion.stderr || veinVersion.stdout);
  assert.equal(veinVersion.stdout.trim(), 'vein 0.4.0', 'Expected v0.4 release build at ./build/vein');
}
const warmups = 2;
const trials = smoke ? 0 : 12;
const outputs = new Map();

function build(work, tool, round, mode) {
  const prod = mode === 'production';
  const dir = join(work, `${tool}-${mode}`);
  rmSync(dir, { recursive: true, force: true });
  const [exe, ...args] = tool === 'vein'
    ? ['./build/vein', 'build', entry, '--outdir', dir, ...(prod ? ['--minify'] : [])]
    : tool === 'esbuild'
      ? [esbuildCLI, entry, '--bundle', '--platform=browser',
        '--format=iife', '--jsx=automatic',
        ...(prod ? ['--minify'] : []),
        `--define:process.env.NODE_ENV="${prod ? 'production' : 'development'}"`,
        '--loader:.svg=file', '--outfile=' + join(dir, 'bundle.js'), '--log-level=warning']
      : [process.execPath, 'realbench/adapter.mjs', tool, entry, dir, mode];
  const env = { ...baseEnv, NODE_ENV: mode };
  const runEnv = tool === 'vein' ? { ...env, PATH: '' } : env;
  const options = { env: runEnv, encoding: 'utf8', timeout: 120000 };
  const start = process.hrtime.bigint();
  const child = spawnSync(exe, args, options);
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (child.error) throw child.error;
  assert.equal(child.status, 0, `${tool} (${mode})\n${child.stderr}${child.stdout}`);

  const files = {};
  const hash = createHash('sha256');
  for (const file of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) {
      const path = join(file.parentPath, file.name);
      files[path.slice(dir.length + 1)] = readFileSync(path);
    }
  }
  for (const name of Object.keys(files).sort()) {
    hash.update(JSON.stringify([name, files[name].length])).update(files[name]);
  }
  const sha256 = hash.digest('hex');
  const key = `${mode}:${sha256}`;
  if (!outputs.has(key)) outputs.set(key, { tool, mode, files });
  rmSync(dir, { recursive: true });
  return { tool, round, warmup: round <= 0, ms, sha256 };
}

function runMode(work, mode) {
  const modeRuns = [];
  for (let i = 0; i < warmups + trials; i++) {
    for (let j = 0; j < tools.length; j++) {
      modeRuns.push(build(work, tools[(i + j) % tools.length], i + 1 - warmups, mode));
    }
  }
  return modeRuns;
}

function summarize(modeRuns, mode) {
  const prod = mode === 'production';
  const summary = {};
  for (const tool of tools) {
    const builds = modeRuns.filter(run => run.tool === tool);
    assert.equal(new Set(builds.map(run => run.sha256)).size, 1, `${tool} (${mode}) output changed`);
    const { files } = outputs.get(`${mode}:${builds[0].sha256}`);
    const js = files['bundle.js'];
    assert(!Object.keys(files).some(name => name.endsWith('.map')), `${tool} (${mode}) unexpected sourcemap`);
    assert.deepEqual(Object.keys(files).filter(name => name.endsWith('.js')), ['bundle.js']);
    if (prod) {
      assert.ok(!js.includes('react-dom-client.development.js'), `${tool} (production) leaked React DOM development`);
    } else {
      assert.ok(js.includes('react-dom-client.development.js'), `${tool} (development) missing React DOM development`);
    }
    const times = builds.filter(run => !run.warmup).map(run => run.ms).sort((a, b) => a - b);
    const mid = trials / 2;
    summary[tool] = {
      jsBytes: js.length, gzipBytes: gzipSync(js).length,
      ...(smoke ? {} : { medianMs: (times[mid - 1] + times[mid]) / 2, p95Ms: times[Math.ceil(trials * .95) - 1] }),
    };
  }
  return summary;
}

function calcStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  return { median, p95, min: sorted[0], max: sorted[sorted.length - 1] };
}

function openSse(url) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];
  let closedError = null;
  let done = false;

  const pump = fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  }).then(async res => {
    assert.equal(res.status, 200, `SSE status ${res.status}`);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/i);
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
    if (err.name !== 'AbortError') {
      closedError = err;
      while (waiters.length > 0) waiters.shift().reject(err);
    }
  });

  function nextEvent(timeoutMs = 15_000) {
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
    nextEvent,
    close: async () => {
      controller.abort();
      await pump;
    },
  };
}

async function measureIncrementalDev() {
  const work = mkdtempSync(resolve('realbench/dev-work-'));
  const tmpDemo = join(work, 'demo');
  const tmpOut = join(work, 'out');
  const demoSrc = resolve('examples/demo');
  const demoNodeModules = join(demoSrc, 'node_modules');
  let child;
  let sse;
  let exited;
  let stdout = '';
  let stderr = '';
  try {
    cpSync(demoSrc, tmpDemo, {
      recursive: true,
      filter: src => !src.endsWith('/node_modules') && !src.endsWith('/.vein'),
    });
    if (existsSync(demoNodeModules)) {
      symlinkSync(demoNodeModules, join(tmpDemo, 'node_modules'));
    }
    const tmpEntry = join(tmpDemo, 'main.tsx');
    const tmpCss = join(tmpDemo, 'style.css');
    const origTsx = readFileSync(tmpEntry, 'utf8');
    const origCss = readFileSync(tmpCss, 'utf8');

    child = spawn('./build/vein', ['dev', tmpEntry, '--port', '0', '--outdir', tmpOut], {
      env: { PATH: '', NODE_DISABLE_COMPILE_CACHE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stopped = false;
    exited = once(child, 'exit').then(([code, signal]) => {
      stopped = true;
      return { code, signal };
    });

    const url = await new Promise((resolveUrl, rejectUrl) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(rejectUrl, new Error(`vein dev startup timeout\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 15_000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
        if (match && Number(match[1]) > 0) finish(resolveUrl, match[0]);
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', err => finish(rejectUrl, err));
      exited.then(({ code, signal }) => {
        finish(rejectUrl, new Error(`vein dev exited early (${code}/${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      });
    });

    sse = openSse(url + '__vein/events');
    const initial = await sse.nextEvent();
    assert.equal(initial.error, null, `Initial dev build failed: ${JSON.stringify(initial)}`);
    let prevVersion = initial.version;
    const samples = [];

    for (let i = 1; i <= 5; i++) {
      await delay(200);
      const start = process.hrtime.bigint();
      writeFileSync(tmpEntry, `${origTsx}\n// vein-bench-tsx-edit-${i}\n`);
      const ev = await sse.nextEvent();
      const sseMs = Number(process.hrtime.bigint() - start) / 1e6;
      assert.notEqual(ev.version, prevVersion, `Expected version bump on TSX edit ${i}`);
      assert.equal(ev.error, null, `TSX edit ${i} failed: ${JSON.stringify(ev)}`);
      assert.equal(ev.cssOnly, false, `TSX edit ${i} should set cssOnly=false`);
      assert.equal(typeof ev.rebuildMs, 'number', `Missing rebuildMs on TSX edit ${i}`);
      prevVersion = ev.version;
      samples.push({ edit: i, kind: 'tsx', version: ev.version, cssOnly: ev.cssOnly, rebuildMs: ev.rebuildMs, sseMs });
    }

    for (let i = 1; i <= 3; i++) {
      await delay(200);
      const start = process.hrtime.bigint();
      writeFileSync(tmpCss, `${origCss}\n/* vein-bench-css-edit-${i} */\n`);
      const ev = await sse.nextEvent();
      const sseMs = Number(process.hrtime.bigint() - start) / 1e6;
      assert.notEqual(ev.version, prevVersion, `Expected version bump on CSS edit ${i}`);
      assert.equal(ev.error, null, `CSS edit ${i} failed: ${JSON.stringify(ev)}`);
      assert.equal(ev.cssOnly, true, `CSS edit ${i} should set cssOnly=true`);
      assert.equal(typeof ev.rebuildMs, 'number', `Missing rebuildMs on CSS edit ${i}`);
      prevVersion = ev.version;
      samples.push({ edit: i, kind: 'css', version: ev.version, cssOnly: ev.cssOnly, rebuildMs: ev.rebuildMs, sseMs });
    }

    await sse.close();
    sse = undefined;
    if (!stopped) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(3000).then(() => { if (!stopped) child.kill('SIGKILL'); })]);
    }
    child = undefined;

    const tsx = samples.filter(s => s.kind === 'tsx');
    const css = samples.filter(s => s.kind === 'css');
    return {
      initialRebuildMs: initial.rebuildMs ?? null,
      tsx: {
        edits: tsx.length,
        rebuildMs: calcStats(tsx.map(s => s.rebuildMs)),
        sseMs: calcStats(tsx.map(s => s.sseMs)),
      },
      css: {
        edits: css.length,
        rebuildMs: calcStats(css.map(s => s.rebuildMs)),
        sseMs: calcStats(css.map(s => s.sseMs)),
      },
      samples,
    };
  } finally {
    if (sse) await sse.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, delay(2000).then(() => { if (child.exitCode === null) child.kill('SIGKILL'); })]);
    }
    rmSync(work, { recursive: true, force: true });
  }
}

const work = mkdtempSync(resolve('realbench/work-'));
let runs;
let runsMinify;
try {
  runs = runMode(work, 'development');
  runsMinify = runMode(work, 'production');
} finally {
  rmSync(work, { recursive: true, force: true });
}

const chrome = await verify(outputs.values());
const summary = summarize(runs, 'development');
const summaryMinify = summarize(runsMinify, 'production');
console.log('Development (React 19.3.1):');
console.table(summary);
console.log('Production --minify (React 19.3.1):');
console.table(summaryMinify);

if (!smoke) {
  const incrementalDev = await measureIncrementalDev();
  console.log('Incremental vein dev (Pigment):');
  console.table({
    'tsx (warm)': {
      edits: incrementalDev.tsx.edits,
      medianRebuildMs: incrementalDev.tsx.rebuildMs.median,
      p95RebuildMs: incrementalDev.tsx.rebuildMs.p95,
      medianSseMs: incrementalDev.tsx.sseMs.median,
      p95SseMs: incrementalDev.tsx.sseMs.p95,
    },
    'css (hot-swap)': {
      edits: incrementalDev.css.edits,
      medianRebuildMs: incrementalDev.css.rebuildMs.median,
      p95RebuildMs: incrementalDev.css.rebuildMs.p95,
      medianSseMs: incrementalDev.css.sseMs.median,
      p95SseMs: incrementalDev.css.sseMs.p95,
    },
  });
  const tsxP95 = incrementalDev.tsx.sseMs.p95;
  const cssP95 = incrementalDev.css.sseMs.p95;
  console.log(
    `Incremental SSE p95 target (< 15ms): tsx=${tsxP95.toFixed(2)}ms (${tsxP95 < 15 ? 'PASS' : 'MISS'}), ` +
    `css=${cssP95.toFixed(2)}ms (${cssP95 < 15 ? 'PASS' : 'MISS'})`,
  );
  const host = { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model,
    node: process.version, chrome };
  const veinSha256 = createHash('sha256').update(readFileSync('build/vein')).digest('hex');
  writeFileSync('realbench/results.json', JSON.stringify({
    host, versions, veinSha256, warmups, trials,
    summary, summaryMinify, incrementalDev, runs, runsMinify,
  }, null, 2) + '\n');
}
