import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  constants, cpSync, existsSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedPage, launchChrome, observationMs, trackAssets } from './browser.mjs';
import { copyPublic } from './build.mjs';
import { binary, checkCache, comparisonScope, options, pins, prepareApp, selectedVersions, shuffle } from './run.mjs';
import { devTools, startDev as startCompetitor } from './tools/dev.mjs';
import { flowEnv, versions as toolVersions } from './tools/index.mjs';

const kinds = ['leaf', 'shared', 'entry'];
const unsupported = reason => ({ status: 'unsupported', reason });
const failure = error => error?.code === 'UNSUPPORTED' ? unsupported(error.message)
  : { status: 'failed', reason: String(error?.message ?? error).slice(0, 1000) };

function inside(root, file) {
  const name = relative(realpathSync(root), realpathSync(resolve(root, file)));
  assert(name && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name),
    `Path outside app: ${file}`);
  return name;
}

function checkIsolation(root) {
  const base = realpathSync(root);
  for (let parent = dirname(base); ; parent = dirname(parent)) {
    assert(!existsSync(join(parent, 'node_modules')), 'App has an ancestor node_modules directory');
    if (parent === dirname(parent)) break;
  }
  // Preserve relative workspace links, but never follow a link into the cache or another project.
  const tree = opendirSync(base, { recursive: true });
  try {
    for (let item; (item = tree.readSync()); ) {
      if (item.isSymbolicLink()) inside(base, join(item.parentPath, item.name));
    }
  } finally {
    tree.closeSync();
  }
}

export async function startFlow({ root, prepared, binary, tool, timeoutMs = 30_000 }) {
  const outdir = resolve(root, '../flow-dev');
  const args = ['dev', prepared.entry, '--port', '0', '--outdir', outdir];
  if (prepared.html) args.push('--html', prepared.html);
  for (const [key, value] of Object.entries(prepared.defines ?? {})) args.push('--define', `${key}=${value}`);
  if (tool === 'flow') {
    for (const [from, to] of Object.entries(prepared.aliases ?? {})) {
      args.push('--alias', `${from}=${resolve(root, to)}`);
    }
    args.push(...(prepared.flowArgs ?? []), ...(prepared.devArgs ?? []));
  }
  const child = spawn(binary, args, { cwd: root, env: flowEnv(tool), stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  let log = '';
  child.stdout.on('data', data => {
    log = (log + data).slice(-4000);
    const match = log.match(/http:\/\/127\.0\.0\.1:\d+\//);
    if (match) ready.resolve(match[0]);
  });
  child.stderr.on('data', data => { log = (log + data).slice(-4000); });
  child.once('error', ready.reject);
  child.once('exit', (code, signal) => ready.reject(new Error(`Flow dev exited (${code}/${signal}): ${log}`)));
  const timeout = setTimeout(() => ready.reject(new Error(`Flow startup timed out: ${log}`)), timeoutMs);
  async function close() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.kill('SIGTERM');
    try { await exited; } finally { clearTimeout(force); }
  }
  try {
    const url = await ready.promise;
    const statusPath = Object.hasOwn(pins, tool) ? '__vein' : '__flow';
    const response = await fetch(url + statusPath, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    assert.equal(response.status, 200);
    const { error } = await response.json();
    if (error) throw new Error(error);
    if (tool === 'flow' && prepared.publicDir) copyPublic(root, prepared.publicDir, outdir);
    return { url, close, comparable: true, execution: 'native' };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function editSource(root, edit) {
  const { file, from, to, selector, expectedText } = edit;
  for (const value of [file, from, to, selector, expectedText]) {
    assert(typeof value === 'string' && value.trim(), `Incomplete ${edit.kind} edit`);
  }
  assert.notEqual(from, to);
  const path = join(root, inside(root, file));
  const original = readFileSync(path);
  const source = original.toString('utf8');
  assert(Buffer.from(source).equals(original), `Expected UTF-8 in ${file}`);
  assert(source.includes(from) && source.indexOf(from) === source.lastIndexOf(from),
    `Expected one edit anchor in ${file}`);
  return { ...edit, path, original, changed: source.replace(from, () => to) };
}

// Poll the rendered text in Chrome, including after a new document loads.
// A dev server notification alone is not a successful update.
async function visible(page, edit, changed, timeout) {
  const handle = await page.waitForFunction(({ selector, expectedText, changed }) => {
    let visibleText = false;
    for (const node of document.querySelectorAll(selector)) {
      if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
          !node.getClientRects().length) continue;
      const text = (node.innerText ?? node.textContent).trim();
      if (text.includes(expectedText)) return changed;
      if (text) visibleText = true;
    }
    return !changed && visibleText;
  }, { selector: edit.selector, expectedText: edit.expectedText, changed }, { timeout });
  const observed = performance.now();
  await handle.dispose();
  return observed;
}

function distribution(samples) {
  const values = samples.map(s => s.ms).sort((a, b) => a - b);
  const n = values.length;
  return {
    count: n, minMs: values[0], medianMs: (values[(n - 1) >> 1] + values[n >> 1]) / 2,
    p95Ms: values[Math.ceil(n * 0.95) - 1], maxMs: values[n - 1],
    reloads: samples.filter(s => s.document === 'reloaded').length,
    retained: samples.filter(s => s.state === 'retained').length,
    lost: samples.filter(s => s.state === 'lost').length,
    unmeasured: samples.filter(s => s.state === 'unmeasured').length,
  };
}

async function trial(page, app, edit, timeout, timed) {
  const probe = app.seedState && app.checkState;
  await visible(page, edit, false, timeout);
  let state;
  if (probe) {
    state = await app.seedState({ page });
    assert.equal(await app.checkState({ page, state }), true, 'Could not establish initial app state');
    await visible(page, edit, false, timeout);
  }
  const marker = await page.evaluate(() => window.__realBenchDocument = crypto.randomUUID());
  const start = timed && performance.now();
  writeFileSync(edit.path, edit.changed);
  const observed = await visible(page, edit, true, timeout);
  await delay(100);
  await visible(page, edit, true, timeout);
  const same = await page.evaluate(id => window.__realBenchDocument === id, marker);
  const retained = probe ? await app.checkState({ page, state }) : null;
  if (probe) assert.equal(typeof retained, 'boolean', 'checkState must return a boolean');
  writeFileSync(edit.path, edit.original);
  await visible(page, edit, false, timeout);
  return { ...(timed && { ms: observed - start }), document: same ? 'same' : 'reloaded',
    state: !probe ? 'unmeasured' : retained ? 'retained' : 'lost' };
}

async function recovery(page, edit, timeout, server) {
  await visible(page, edit, false, timeout);
  const overlay = page.locator('vite-error-overlay, webpack-dev-server-overlay, #webpack-dev-server-client-overlay, pre')
    .filter({ hasText: /(?:Flow|Vein) build failed|unterminated|syntax error|unexpected token/i }).first();
  assert(!await overlay.isVisible(), 'Error overlay already visible');
  const before = await server.diagnostics?.() ?? '';
  let evidence;
  const onError = message => {
    if (message.type() === 'error' && /unterminated|syntax error|unexpected token/i.test(message.text())) {
      evidence = 'console';
    }
  };
  page.on('console', onError);
  try {
    writeFileSync(edit.path, Buffer.concat([edit.original, Buffer.from('\n"realbench-unterminated\n')]));
    const deadline = performance.now() + timeout;
    while (!evidence && performance.now() < deadline) {
      await delay(50);
      const current = await server.diagnostics?.() ?? '';
      const added = current.startsWith(before) ? current.slice(before.length) : current;
      if (/unterminated|syntax error|unexpected token/i.test(added)) {
        evidence = 'server';
      }
      if (await overlay.isVisible()) evidence = 'overlay';
    }
  } finally {
    page.off('console', onError);
    writeFileSync(edit.path, edit.original);
  }
  if (!evidence) return { status: 'unobserved', reason: 'No visible error or syntax diagnostic' };
  let mode = 'automatic';
  try {
    await overlay.waitFor({ state: 'hidden', timeout });
  } catch (error) {
    if (error.name !== 'TimeoutError') throw error;
    mode = 'manual-reload';
    await page.reload();
  }
  await delay(200);
  await visible(page, edit, false, timeout);
  writeFileSync(edit.path, edit.changed);
  try {
    try {
      await visible(page, edit, true, timeout);
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      mode = 'manual-reload';
      await page.reload();
      await visible(page, edit, true, timeout);
    }
    await overlay.waitFor({ state: 'hidden', timeout });
    return { status: 'passed', evidence, mode };
  } finally {
    writeFileSync(edit.path, edit.original);
  }
}

export async function measureIncremental({ browser, root, app, prepared, tool, startDev,
  trials = 0, warmups = trials ? 2 : 0, timeoutMs = 10_000, openPage = isolatedPage, variant = 'raw', workDir = tmpdir() }) {
  const rows = kinds.map(kind => ({ kind, ...unsupported('No edit for this kind') }));
  const result = { app: app.project.id, tool, variant, edits: rows, recovery: unsupported('No working script edit') };
  if (tool === 'original' || (!prepared?.compare && !app.edits?.length && (tool !== 'flow' || trials))) {
    if (tool === 'original') for (const row of rows) Object.assign(row, unsupported('Production reference only'));
    return { ...result, comparable: false, ...unsupported(tool === 'original' ? 'Production reference only' : 'No edit fixtures') };
  }
  const flow = tool === 'flow' || Object.hasOwn(pins, tool);
  if (!flow && !devTools.includes(tool)) {
    const unavailable = unsupported('No integrated browser update adapter');
    for (const row of rows) Object.assign(row, unavailable);
    return { ...result, comparable: false, ...unavailable };
  }
  result.adaptations = [...(prepared.adaptations ?? [])];
  if (tool === 'flow' && (prepared.flowArgs?.length || prepared.devArgs?.length)) {
    result.adaptations.push(`Current Flow flags: ${[...(prepared.flowArgs ?? []), ...(prepared.devArgs ?? [])].join(' ')}`);
  }
  if (tool === 'flow' && process.env.FLOW_SASS) result.adaptations.push(`FLOW_SASS=${process.env.FLOW_SASS}`);
  if (flow && Object.keys(prepared.aliases ?? {}).length) {
    result.adaptations.push(tool === 'flow' ? 'Resolve app aliases from the disposable project root.'
      : 'Vein has no alias flag. Resolution requires app tsconfig paths.');
  }
  const edits = app.edits ?? [];
  for (const row of rows) {
    if (edits.some(edit => edit.kind === row.kind)) {
      row.status = 'not-run';
      delete row.reason;
    }
  }
  assert(Number.isSafeInteger(trials) && trials >= 0 && Number.isSafeInteger(warmups) && warmups >= 0);
  assert(trials || !warmups, 'Correctness checks do not run warmups');
  assert(['raw', 'adapted'].includes(variant));
  const work = mkdtempSync(join(workDir, 'flow-oss-dev-'));
  const copy = join(work, 'app');
  let server, phase = 'setup';
  try {
    const raw = inside(root, prepared.entry);
    const entry = variant === 'raw' ? raw : inside(root, prepared.adaptedEntry);
    if (variant === 'adapted') {
      assert(readFileSync(join(root, raw)).equals(readFileSync(join(root, entry))),
        'Adapted entry must match original source bytes');
    }
    result.entry = entry;
    cpSync(root, copy, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    checkIsolation(copy);
    const config = { ...prepared, root: copy, project: app.project, entry,
      defines: prepared.compare ? { ...prepared.defines, 'process.env.NODE_ENV': '"development"' } : prepared.defines,
      html: prepared.html ? inside(root, prepared.html) : undefined };
    phase = 'server';
    const start = trials && performance.now();
    server = await startDev({ root: copy, prepared: config, tool });
    if (trials) result.startupMs = performance.now() - start;
    if (prepared.compare) {
      comparisonScope(result, server);
      if (!result.comparable) result.comparisonReason = result.reason;
    }
    result.adaptations.push(...(server.adaptations ?? []));
    const { url } = server;
    assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname), 'Non-local dev URL');
    phase = 'runtime';
    const blocked = new Set();
    async function withPage(action, { probingRecovery = false } = {}) {
      const page = await openPage(browser, url, { blocked, userAgent: app.project.id === 'actual' ? 'playwright' : undefined });
      // Chrome can report a missing nosniff stylesheet as ERR_ABORTED instead of a 404.
      const assets = (tool === 'flow' || prepared.compare) && !probingRecovery &&
        trackAssets(page, new URL(url).origin, { requireStyles: !result.verified });
      const errors = [];
      page.on('pageerror', error => {
        // Webpack can throw the injected compile diagnostic in the browser too.
        if (probingRecovery && error.message.includes('realbench-unterminated') &&
            /unterminated string|syntax error/i.test(error.message)) return;
        errors.push(error.message);
      });
      page.setDefaultTimeout(timeoutMs);
      try {
        const value = await action(page);
        assert.equal(errors.length, 0, errors.join('; '));
        if (assets && assets.missingAssets.size) {
          throw new Error(`Missing required assets: ${[...assets.missingAssets].join(', ')}`);
        }
        return value;
      } finally {
        result.blockedOrigins = [...blocked];
        if (assets && assets.networkErrors.size) {
          result.networkErrors = [...new Set([...(result.networkErrors ?? []), ...assets.networkErrors])];
        }
        if (errors.length) result.pageErrors = errors.slice(0, 10);
        await page.context().close();
      }
    }
    await withPage(async page => {
      await app.verify({ page, url });
      await page.waitForLoadState('load');
      result.interactionPassed = true;
      result.observationMs = observationMs;
      await delay(observationMs);
    });
    result.verified = true;
    if (!edits.length) return Object.assign(result, unsupported('Interaction passed. No edit fixtures'));
    phase = 'edit';
    let script;
    for (const item of edits) {
      const row = rows.find(r => r.kind === item.kind);
      assert(row && !row.samples, `Unknown or duplicate edit kind: ${item.kind}`);
      row.file = item.file;
      row.samples = [];
      try {
        if (variant === 'adapted' && inside(root, item.file) === raw) row.file = entry;
        const edit = editSource(copy, { ...item, file: row.file });
        try {
          for (let i = 0; i < warmups + (trials || 1); i++) {
            const sample = await withPage(async page => {
              await page.goto(url);
              return trial(page, app, edit, timeoutMs, trials > 0);
            });
            row.samples.push(trials ? { warmup: i < warmups, ...sample } : sample);
          }
        } finally {
          if (!readFileSync(edit.path).equals(edit.original)) writeFileSync(edit.path, edit.original);
        }
        row.status = 'passed';
        if (trials) row.summary = distribution(row.samples.slice(warmups));
        if (!script && /\.[cm]?[jt]sx?$/i.test(edit.file)) script = edit;
      } catch (error) {
        Object.assign(row, failure(error));
      }
    }
    if (script) {
      try {
        result.recovery = await withPage(async page => {
          await page.goto(url);
          return recovery(page, script, timeoutMs, server);
        }, { probingRecovery: true });
      } catch (error) {
        result.recovery = failure(error);
      }
    }
    result.status = rows.some(row => row.status === 'failed') ? 'failed' : 'passed';
    if (result.status === 'failed') result.phase = 'edit';
    else if (result.recovery.status === 'failed') result.phase = 'recovery';
    return result;
  } catch (error) {
    Object.assign(result, { phase }, failure(error));
    if (result.status === 'unsupported') {
      for (const row of rows) if (row.status === 'not-run') Object.assign(row, unsupported(result.reason));
    }
    const diagnostics = await server?.diagnostics?.();
    if (diagnostics) result.diagnostics = diagnostics;
    return result;
  } finally {
    try {
      await server?.close();
    } catch (error) {
      result.closeError = failure(error).reason;
      if (result.status !== 'failed') Object.assign(result, { phase: 'server' }, failure(error));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    if (prepared.compare && (result.status !== 'passed' || result.recovery.status !== 'passed')) {
      result.comparable = false;
    }
  }
}

async function main() {
  const config = options('incremental');
  if (!config) return;
  assert(!process.env.NODE_PATH, 'Unset NODE_PATH before running RealBench');
  const { apps: selectedApps, tools: selectedTools, seed, trials, warmups, output } = config;
  const binaries = {};
  for (const tool of selectedTools) {
    if (tool !== 'flow' && !Object.hasOwn(pins, tool)) continue;
    try {
      binaries[tool] = binary(config[tool], pins[tool]);
    } catch (error) {
      if (!config.compare) throw error;
      binaries[tool] = { path: config[tool], failure: error.message };
    }
  }
  const versions = { node: process.version, ...selectedVersions(config, binaries, toolVersions) };
  const cache = checkCache(config.cache);
  mkdirSync(dirname(output), { recursive: true });
  const browser = await launchChrome();
  versions.chrome = browser.version();
  const report = { started: new Date().toISOString(), kind: config.kind, current: config.current, compare: config.compare,
    versions, binaries, seed, warmups, trials, apps: selectedApps, tools: selectedTools, projects: [], results: [] };
  function save() {
    writeFileSync(`${output}.tmp`, JSON.stringify(report, null, 2) + '\n');
    renameSync(`${output}.tmp`, output);
  }
  let expected = selectedApps.length * selectedTools.length;
  try {
    for (const id of selectedApps) {
      let prepared;
      let app;
      try {
        prepared = await prepareApp(id, cache, config.current, config.compare);
        const descriptor = await import(`./apps/${id}/index.mjs`);
        app = { ...descriptor, ...prepared };
        report.projects.push(app.project);
      } catch (error) {
        console.error(`${id}/prepare: ${error.message}`);
        for (const tool of selectedTools) report.results.push({ app: id, tool, phase: 'prepare', comparable: false,
          ...failure(error), edits: kinds.map(kind => ({ kind, status: 'not-run' })),
          recovery: unsupported('No working script edit') });
        save();
        continue;
      }
      for (const tool of shuffle(selectedTools, seed)) {
        const variants = prepared.adaptedEntry && tool !== 'original' ? ['raw', 'adapted'] : ['raw'];
        expected += variants.length - 1;
        for (const variant of variants) {
          let result;
          try {
            if (binaries[tool]?.failure) throw new Error(binaries[tool].failure);
            result = await measureIncremental({ browser, root: prepared.root, app, prepared, tool,
              workDir: cache, variant, trials, warmups,
              startDev: binaries[tool] ? options => startFlow({ ...options, binary: binaries[tool].path }) : startCompetitor });
          } catch (error) {
            result = { app: id, tool, variant, phase: error.code === 'DEV_SERVER_EXIT' ? 'server' : 'setup',
              ...failure(error), comparable: false, edits: kinds.map(kind => ({ kind, status: 'not-run' })),
              recovery: unsupported('No working script edit') };
          }
          console.log(`${id}/${tool}/${variant}: ${result.status}`, result.reason ?? '');
          for (const edit of result.edits) {
            if (edit.status === 'failed') console.error(`${edit.kind}: ${edit.reason}`);
          }
          if (result.recovery) console.log(`recovery: ${result.recovery.status}`, result.recovery.reason ?? '');
          report.results.push(result);
        }
      }
      save();
    }
    assert.equal(report.results.length, expected);
    console.log(output);
    if (report.results.some(r => r.status === 'failed' || r.recovery?.status === 'failed')) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await main();
