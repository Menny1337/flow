import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  constants, cpSync, existsSync, mkdtempSync, opendirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const kinds = ['leaf', 'shared', 'entry'];
const tools = ['vein05', 'vein06', 'esbuild', 'rolldown', 'rspack', 'vite', 'webpack', 'bun', 'original'];
const apps = ['todomvc', 'svgomg', 'takenote', 'p5', 'monkeytype', 'excalidraw', 'memos', 'actual'];
const unsupported = reason => ({ status: 'unsupported', reason });
const failure = error => error.code === 'UNSUPPORTED' ? unsupported(error.message)
  : { status: 'failed', reason: error.message.slice(0, 1000) };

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

export async function startVein({ root, prepared, binary, timeoutMs = 30_000 }) {
  if (Object.keys(prepared.aliases ?? {}).length) {
    throw Object.assign(new Error('Vein dev has no alias flag'), { code: 'UNSUPPORTED' });
  }
  const args = ['dev', prepared.entry, '--port', '0', '--outdir', resolve(root, '../vein-dev')];
  if (prepared.html) args.push('--html', prepared.html);
  for (const [key, value] of Object.entries(prepared.defines ?? {})) args.push('--define', `${key}=${value}`);
  const child = spawn(binary, args, { cwd: root, env: { PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  let log = '';
  child.stdout.on('data', data => {
    log = (log + data).slice(-4000);
    const match = log.match(/http:\/\/127\.0\.0\.1:\d+\//);
    if (match) ready.resolve(match[0]);
  });
  child.stderr.on('data', data => { log = (log + data).slice(-4000); });
  child.once('error', ready.reject);
  child.once('exit', (code, signal) => ready.reject(new Error(`Vein dev exited (${code}/${signal}): ${log}`)));
  const timeout = setTimeout(() => ready.reject(new Error(`Vein startup timed out: ${log}`)), timeoutMs);
  async function close() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.kill('SIGTERM');
    try { await exited; } finally { clearTimeout(force); }
  }
  try {
    const url = await ready.promise;
    const response = await fetch(`${url}__vein`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    assert.equal(response.status, 200);
    const { error } = await response.json();
    if (error) throw new Error(error);
    return { url, close };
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

async function trial(page, app, edit, timeout) {
  const probe = app.seedState && app.checkState;
  await visible(page, edit, false, timeout);
  let state;
  if (probe) {
    state = await app.seedState({ page });
    assert.equal(await app.checkState({ page, state }), true, 'Could not establish initial app state');
    await visible(page, edit, false, timeout);
  }
  const marker = await page.evaluate(() => window.__realBenchDocument = crypto.randomUUID());
  const start = performance.now();
  writeFileSync(edit.path, edit.changed);
  const ms = await visible(page, edit, true, timeout) - start;
  await delay(100);
  await visible(page, edit, true, timeout);
  const same = await page.evaluate(id => window.__realBenchDocument === id, marker);
  const retained = probe ? await app.checkState({ page, state }) : null;
  if (probe) assert.equal(typeof retained, 'boolean', 'checkState must return a boolean');
  writeFileSync(edit.path, edit.original);
  await visible(page, edit, false, timeout);
  return { ms, document: same ? 'same' : 'reloaded',
    state: !probe ? 'unmeasured' : retained ? 'retained' : 'lost' };
}

async function recovery(page, edit, timeout, server) {
  await visible(page, edit, false, timeout);
  const overlay = page.locator('vite-error-overlay, webpack-dev-server-overlay, #webpack-dev-server-client-overlay, pre')
    .filter({ hasText: /Vein build failed|unterminated|syntax error|unexpected token/i }).first();
  assert(!await overlay.isVisible(), 'Error overlay already visible');
  const before = JSON.stringify(await server.diagnostics?.());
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
      const current = JSON.stringify(await server.diagnostics?.());
      if (current && current !== before && /unterminated|syntax error|unexpected token/i.test(current)) {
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
  trials = 20, warmups = 2, timeoutMs = 10_000, openPage, variant = 'raw', workDir = tmpdir() }) {
  const rows = kinds.map(kind => ({ kind, ...unsupported('No edit for this kind') }));
  const result = { app: app.project.id, tool, variant, edits: rows, recovery: unsupported('No working script edit') };
  if (tool === 'original' || !app.edits?.length) {
    if (tool === 'original') for (const row of rows) Object.assign(row, unsupported('Production reference only'));
    return { ...result, ...unsupported(tool === 'original' ? 'Production reference only' : 'No edit fixtures') };
  }
  for (const row of rows) {
    if (app.edits.some(edit => edit.kind === row.kind)) {
      row.status = 'not-run';
      delete row.reason;
    }
  }
  assert(Number.isSafeInteger(trials) && trials > 0 && Number.isSafeInteger(warmups) && warmups >= 0);
  assert(['raw', 'adapted'].includes(variant));
  const work = mkdtempSync(join(workDir, 'vein-oss-dev-'));
  const copy = join(work, 'app');
  let server;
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
      html: prepared.html ? inside(root, prepared.html) : undefined };
    const start = performance.now();
    server = await startDev({ root: copy, prepared: config, tool });
    result.startupMs = performance.now() - start;
    const { url } = server;
    assert(['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname), 'Non-local dev URL');
    openPage ??= (await import('./browser.mjs')).isolatedPage;
    async function withPage(action) {
      const page = await openPage(browser, url, app.project.id === 'actual' ? { userAgent: 'playwright' } : {});
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.setDefaultTimeout(timeoutMs);
      try {
        const value = await action(page);
        assert.equal(errors.length, 0, errors.join('; '));
        return value;
      } finally {
        await page.context().close();
      }
    }
    await withPage(page => app.verify({ page, url }));
    result.verified = true;
    let script;
    for (const item of app.edits) {
      const row = rows.find(r => r.kind === item.kind);
      assert(row && !row.samples, `Unknown or duplicate edit kind: ${item.kind}`);
      row.file = item.file;
      row.samples = [];
      try {
        if (variant === 'adapted' && inside(root, item.file) === raw) row.file = entry;
        const edit = editSource(copy, { ...item, file: row.file });
        try {
          for (let i = 0; i < warmups + trials; i++) {
            const sample = await withPage(async page => {
              await page.goto(url);
              return trial(page, app, edit, timeoutMs);
            });
            row.samples.push({ warmup: i < warmups, ...sample });
          }
        } finally {
          if (!readFileSync(edit.path).equals(edit.original)) writeFileSync(edit.path, edit.original);
        }
        row.status = 'passed';
        row.summary = distribution(row.samples.slice(warmups));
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
        });
      } catch (error) {
        result.recovery = failure(error);
      }
    }
    result.status = rows.some(row => row.status === 'failed') ? 'failed' : 'passed';
    return result;
  } catch (error) {
    return { ...result, ...failure(error) };
  } finally {
    try { await server?.close(); } finally { rmSync(work, { recursive: true, force: true }); }
  }
}

function filter(value, available) {
  if (value === undefined) return available;
  const selected = value.split(',');
  for (const name of selected) assert(available.includes(name), `Unknown selection: ${name}`);
  assert.equal(new Set(selected).size, selected.length, 'Duplicate selection');
  return selected;
}

async function main() {
  assert(!process.env.NODE_PATH, 'Unset NODE_PATH before running RealBench');
  const { values } = parseArgs({ options: {
    apps: { type: 'string' }, tools: { type: 'string' }, cache: { type: 'string' },
    vein05: { type: 'string' }, vein06: { type: 'string' }, output: { type: 'string' },
    trials: { type: 'string' }, smoke: { type: 'boolean' },
  } });
  assert(values.output, 'Use --output <incremental.json>');
  const selectedApps = filter(values.apps, apps);
  const selectedTools = filter(values.tools, tools);
  const trials = Number(values.trials ?? (values.smoke ? 1 : 20));
  const warmups = values.smoke ? 0 : 2;
  assert(Number.isSafeInteger(trials) && trials > 0, 'Expected a positive trial count');
  const binaries = {};
  const versions = { node: process.version };
  for (const tool of selectedTools) {
    if (!['vein05', 'vein06'].includes(tool)) continue;
    assert(values[tool], `Expected --${tool} <binary>`);
    const binary = resolve(values[tool]);
    const version = execFileSync(binary, ['--version'], { env: { PATH: '' }, encoding: 'utf8' }).trim();
    assert.equal(version, tool === 'vein05' ? 'vein 0.5.0' : 'vein 0.6.0');
    binaries[tool] = binary;
    versions[tool] = { version, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex') };
  }
  const { defaultCache, prepareApp } = await import('./run.mjs');
  const cache = values.cache ? resolve(values.cache) : defaultCache;
  const { launchChrome } = await import('./browser.mjs');
  const { startDev } = await import('./tools/dev.mjs');
  const browser = await launchChrome();
  versions.chrome = browser.version();
  const report = { versions, warmups, trials, apps: selectedApps, tools: selectedTools, results: [] };
  let expected = selectedApps.length * selectedTools.length;
  try {
    for (const id of selectedApps) {
      let prepared;
      let app;
      try {
        prepared = await prepareApp(id, cache);
        const descriptor = await import(`./apps/${id}/index.mjs`);
        app = { ...descriptor, ...prepared };
      } catch (error) {
        console.error(`${id}/prepare: ${error.message}`);
        for (const tool of selectedTools) report.results.push({ app: id, tool, phase: 'prepare', ...failure(error) });
        continue;
      }
      for (const tool of selectedTools) {
        const variants = prepared.adaptedEntry && tool !== 'original' ? ['raw', 'adapted'] : ['raw'];
        expected += variants.length - 1;
        for (const variant of variants) {
          const result = await measureIncremental({ browser, root: prepared.root, app, prepared, tool,
            workDir: cache, variant, trials, warmups,
            startDev: binaries[tool] ? options => startVein({ ...options, binary: binaries[tool] }) : startDev });
          console.log(`${id}/${tool}/${variant}: ${result.status}`, result.reason ?? '');
          report.results.push(result);
        }
      }
    }
    assert.equal(report.results.length, expected);
    writeFileSync(`${values.output}.tmp`, JSON.stringify(report, null, 2) + '\n');
    renameSync(`${values.output}.tmp`, values.output);
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await main();
