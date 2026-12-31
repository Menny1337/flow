#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { arch, cpus, homedir, platform, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bundleShell, launchChrome, verifyOutput } from './browser.mjs';
import { checkOutputPath, copyPublic, inside, measure, meter, sizes, snapshot, supplemental } from './build.mjs';
import { save } from './report.mjs';

const here = import.meta.dirname;
export const defaultCache = join(homedir(), '.cache', 'flow-realbench', 'oss');
const baselineApps = ['todomvc', 'svgomg', 'takenote', 'p5', 'monkeytype', 'excalidraw', 'memos', 'actual'];
export const apps = [...baselineApps, 'monaco'];
const historical = ['vein05', 'vein06', 'esbuild', 'rolldown', 'rspack', 'vite', 'webpack', 'bun', 'original'];
const comparison = ['flow', 'esbuild', 'rolldown', 'rspack', 'vite', 'bun'];
export const tools = ['flow', ...historical];
export const pins = {
  vein05: { ref: '409fa2e33412ea3f76d4f7ddb06e7cda74b087fc', version: 'vein 0.5.0' },
  vein06: { ref: '4bf79933078ad354f906b9e79bcfc887051c3bda', version: 'vein 0.6.0' },
};

export function selection(value, allowed) {
  if (value == null) return allowed;
  const values = value.split(',');
  if (values.some(id => !allowed.includes(id)) || new Set(values).size !== values.length) {
    throw new Error(`Expected a comma-separated subset of ${allowed.join(',')}, got ${value}`);
  }
  return values;
}

function integer(value, min) {
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > 0xffffffff) {
    throw new Error(`Expected an integer in ${min}..4294967295, got ${value}`);
  }
  return Number(value);
}

export function options(script, args = process.argv.slice(2)) {
  const live = script === 'incremental';
  const string = { type: 'string' };
  const boolean = { type: 'boolean' };
  const { values } = parseArgs({ args, options: {
    apps: string, tools: string, seed: string, trials: string,
    cache: string, flow: string, vein05: string, vein06: string, output: string,
    compare: boolean, historical: boolean, smoke: boolean, help: boolean,
    ...(!live && { modes: string, lanes: string, prepare: boolean }),
  } });
  if (values.help) {
    console.log(`node realbench/oss/${script}.mjs [--apps ${apps}]
  [--flow FILE] [--compare [--tools ${comparison}] | --historical | --tools ${tools}]
  [--seed 42] [--smoke | --trials N] [--cache DIR] [--output FILE.json]
  [--vein05 FILE] [--vein06 FILE]${live ? '' : ' [--prepare] [--modes development,production] [--lanes process,persistent,original]'}
Default: one correctness pass with build/flow only. Use --trials N for timing.
Monaco is a current Flow build workload only. Live, comparison and historical defaults use the original eight apps.`);
    return;
  }
  const compare = values.compare ?? false;
  if (compare && (values.historical || values.vein05 != null || values.vein06 != null)) {
    throw new Error('--compare requires current inputs, not frozen releases');
  }
  if (values.historical && values.tools != null) throw new Error('Choose --historical or --tools');
  if ([values.prepare, values.smoke, values.trials != null].filter(Boolean).length > 1) {
    throw new Error('Choose only one of --prepare, --smoke or --trials');
  }
  const trials = values.trials == null ? 0 : integer(values.trials, 1);
  const kind = values.prepare ? 'prepare' : trials ? 'full' : 'check';
  const name = values.prepare ? 'prepare' : `${live ? 'edit' : 'build'}-${trials ? 'trials' : 'check'}`;
  const output = resolve(values.output ?? join(here, `${compare ? 'compare-' : ''}${name}.json`));
  if (!output.endsWith('.json')) throw new Error('--output must end in .json');
  const selected = compare ? selection(values.tools, comparison)
    : values.historical ? historical : selection(values.tools ?? 'flow', tools);
  const current = compare || selected.includes('flow');
  if (!compare && current && selected.length !== 1) throw new Error('Run current Flow separately from historical tools');
  if (!current && values.flow != null) throw new Error('--flow requires the current Flow selection');
  const lanes = compare ? ['process'] : ['process', 'persistent', 'original'];
  const availableApps = current ? apps : baselineApps;
  const defaultApps = live || compare ? baselineApps : availableApps;
  return {
    kind, output, current, compare, cache: resolve(values.cache ?? defaultCache),
    apps: values.apps == null ? defaultApps : selection(values.apps, availableApps), tools: selected,
    ...(!live && {
      modes: selection(values.modes, ['development', 'production']),
      lanes: selection(values.lanes ?? (current ? 'process' : trials ? undefined : 'process,original'), lanes),
    }),
    seed: integer(values.seed ?? '42', 0), trials, warmups: trials ? 2 : 0,
    flow: resolve(values.flow ?? join(here, '../../build/flow')),
    vein05: resolve(values.vein05 ?? 'build/vein05'), vein06: resolve(values.vein06 ?? 'build/vein06'),
  };
}

export function binary(path, pin) {
  const version = spawnSync(path, ['--version'], { env: { PATH: '' }, encoding: 'utf8', timeout: 5000 });
  if (version.error) throw version.error;
  const reported = version.stdout.trim();
  if (version.status !== 0 || (pin ? reported !== pin.version : !/^flow \d+\.\d+\.\d+\S*$/.test(reported))) {
    throw new Error(`Expected ${pin?.version ?? 'a Flow version'} at ${path}, got ${version.stdout || version.stderr}`);
  }
  return { ref: pin?.ref ?? null, version: reported, path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

export function selectedBinaries(config, { failFast = false } = {}) {
  const binaries = {};
  if (config.kind === 'prepare') return binaries;
  for (const tool of config.tools) {
    if (tool !== 'flow' && !Object.hasOwn(pins, tool)) continue;
    const path = config[tool];
    const pin = pins[tool];
    try {
      binaries[tool] = binary(path, pin);
    } catch (error) {
      if (failFast) throw error;
      binaries[tool] = { ...pin, path, failure: error.message };
    }
  }
  return binaries;
}

export function checkCache(cache = defaultCache) {
  const dir = resolve(cache);
  const appsDir = join(dir, 'apps');
  let existing = appsDir;
  while (!existsSync(existing)) existing = dirname(existing);
  for (const start of [appsDir, realpathSync(existing)]) {
    for (let path = start; ; path = dirname(path)) {
      const modules = join(path, 'node_modules');
      if (existsSync(modules)) throw new Error(`Choose an isolated --cache. Found ancestor ${modules}`);
      if (path === dirname(path)) break;
    }
  }
  return dir;
}

export async function prepareApp(id, cache = defaultCache, current = true, compare = false) {
  if (!apps.includes(id)) throw new Error(`Unknown app: ${id}`);
  if (!current && !baselineApps.includes(id)) throw new Error(`No historical inputs for ${id}`);
  const dir = checkCache(current ? join(cache, 'current') : cache);
  const root = join(dir, 'apps', id);
  checkOutputPath(resolve(cache), root);
  const { project, prepare, verify, edits = [] } = await import(`./apps/${id}/index.mjs`);
  if (project.id !== id || !/^[a-f0-9]{40}$/.test(project.ref) || !project.repo || typeof verify !== 'function') {
    throw new Error(`Invalid project metadata or verifier: ${id}`);
  }
  mkdirSync(root, { recursive: true });
  const prepared = await prepare({ root, current }) ?? {};
  const { html, defines = {}, aliases = {}, adaptations = [], original, staticDir } = prepared;
  const flowArgs = current ? prepared.flowArgs ?? [] : [];
  const productionFlowArgs = current ? prepared.productionFlowArgs ?? flowArgs : [];
  const devArgs = current ? prepared.devArgs ?? [] : [];
  const publicDir = current ? prepared.publicDir : undefined;
  for (const args of [flowArgs, productionFlowArgs, devArgs]) {
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
      throw new Error('Expected flowArgs to be an array of CLI arguments');
    }
  }
  const entry = inside(root, compare ? project.entry : prepared.entry ?? project.entry);
  const adaptedEntry = !compare && prepared.adaptedEntry ? inside(root, prepared.adaptedEntry) : undefined;
  const template = html ? inside(root, html) : undefined;
  for (const path of [entry, template].filter(Boolean)) {
    if (!statSync(path).isFile()) throw new Error(`Expected a file: ${path}`);
  }
  return { root, project, current, compare, entry, adaptedEntry, html: template, defines, aliases, adaptations, flowArgs,
    productionFlowArgs, devArgs, publicDir, original, staticDir, edits, verify };
}

export function selectedVersions(config, binaries, versions) {
  if (!config.current) return versions;
  return Object.fromEntries(config.tools.map(tool =>
    [tool, (tool === 'flow' ? binaries.flow?.version : versions[tool]) ?? null]));
}

export function comparisonScope(row, adapter) {
  if (adapter.execution) row.execution = adapter.execution;
  if (row.comparable === false) return;
  row.comparable = adapter.comparable === true;
  if (!row.comparable) row.reason = adapter.reason || 'Adapter did not confirm equivalent work';
}

export function shuffle(items, seed) {
  const order = [...items];
  for (let i = order.length - 1; i > 0; i--) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function fail(row, stage, error) {
  row.comparable = false;
  row.failure = { stage, message: String(error?.message ?? error).slice(-8192) };
  row.status = stage === 'setup' ? 'not measured' : stage === 'compiler' ? 'unsupported' : 'partial';
  console.error(`${row.id} ${row.pass} ${row.mode} ${row.lane} ${row.tool}: ${stage}: ${row.failure.message}`);
}

function matrix(id, config, pass = 'raw') {
  const rows = [];
  for (const mode of config.modes) {
    for (const lane of config.lanes) {
      for (const tool of config.tools) {
        if ((lane === 'original') !== (tool === 'original') || (tool === 'original' && mode !== 'production')) continue;
        if (pass === 'adapted' && tool === 'original') continue;
        rows.push({ id, pass: tool === 'original' ? 'original' : pass, mode, lane, tool,
          status: 'not measured', adaptations: [], samples: [], outputs: [] });
      }
    }
  }
  return rows;
}

async function inspect(row, output, app, report) {
  const { files, html, sha256, generated } = output;
  const record = { sha256, html, generated };
  row.outputs.push(record);
  const browser = await launchChrome();
  try {
    report.machine.chrome = browser.version();
    if (generated) {
      const template = app.html ? readFileSync(app.html, 'utf8') : '<div id="root"></div>';
      files.set(html, Buffer.from(await bundleShell(browser, template, files.has('bundle.css'))));
      const note = `Harness supplied ${app.html ? 'the app template' : '#root'} for bundle.js`;
      if (!row.adaptations.includes(note)) row.adaptations.push(note);
    }
    const verify = context => app.verify({ ...context, mode: row.mode, files });
    const { initial, lazy, ...verification } = await verifyOutput(browser, files, html, verify, row.id);
    record.verification = verification;
    let failure = verification.failure;
    if (failure != null && !app.current && app.staticDir && row.id === 'svgomg' && row.lane !== 'original') {
      const extra = supplemental(app.root, app.staticDir, files);
      if (extra.size) {
        const copy = new Map([...files, ...extra]);
        const { initial, lazy, ...retry } = await verifyOutput(browser, copy, html, app.verify, row.id);
        record.supplement = { files: [...extra.keys()], verification: retry };
        if (report.config.trials) record.supplement.bytes = sizes(extra, initial, lazy);
        failure = retry.failure;
        row.pageOnly = true;
        const note = 'Page only: Gulp worker, CSS and font builds excluded';
        if (!row.adaptations.includes(note)) row.adaptations.push(note);
      }
    }
    if (generated) files.delete(html);
    if (report.config.trials) record.bytes = sizes(files, initial, lazy);
    if (failure != null) fail(row, 'runtime', failure);
    else row.status = row.adaptations.length ? 'adapted' : 'native';
  } finally {
    await browser.close();
  }
}

async function record(row, app, report, round, sample, outdir, root, html) {
  sample.round = round;
  sample.order = report.invocations++;
  row.samples.push(sample);
  if (sample.failure != null) throw new Error(sample.failure);
  checkOutputPath(root, outdir);
  if (app.publicDir && (row.tool === 'flow' || app.compare)) copyPublic(app.root, app.publicDir, outdir);
  const output = snapshot(outdir, html);
  sample.sha256 = output.sha256;
  if (!row.outputs.some(item => item.sha256 === output.sha256)) {
    try {
      await inspect(row, output, app, report);
    } catch (error) {
      fail(row, 'setup', error);
    }
  }
}

function adapterOptions(row, app, config, outdir) {
  const { root, html, aliases, project, publicDir, staticDir, current, compare } = app;
  const entry = row.pass === 'adapted' ? app.adaptedEntry : app.entry;
  const defines = compare ? { ...app.defines, 'process.env.NODE_ENV': JSON.stringify(row.mode) } : app.defines;
  return { root, entry, html, defines, aliases, project, publicDir, staticDir, current, compare,
    outdir, tool: row.tool, mode: row.mode,
    flow: config.flow, vein05: config.vein05, vein06: config.vein06,
    flowArgs: row.mode === 'production' ? app.productionFlowArgs : app.flowArgs };
}

async function build(row, app, work, report, round, command) {
  const { config } = report;
  const original = row.lane === 'original';
  let stage = 'setup';
  let backup, outdir, clean = false;
  try {
    const cwd = original ? inside(app.root, app.original.cwd ?? '.', true) : app.root;
    outdir = original ? inside(cwd, app.original.outdir) : join(work, row.tool);
    const root = original ? app.root : work;
    checkOutputPath(root, outdir);
    if (original && existsSync(outdir)) {
      const saved = join(mkdtempSync(join(config.cache, 'saved-')), 'output');
      renameSync(outdir, saved);
      backup = saved;
    }
    clean = true;
    const spec = original ? { ...app.original, cwd } : await command(adapterOptions(row, app, config, outdir));
    if (config.compare) comparisonScope(row, spec);
    row.adaptations = [...new Set([...row.adaptations, ...(spec.adaptations ?? [])])];
    row.command ??= { cmd: spec.cmd, args: spec.args, cwd: spec.cwd ?? cwd };
    stage = 'compiler';
    const sample = await measure({ ...spec, cwd: spec.cwd ?? cwd }, row.mode, config.trials > 0);
    await record(row, app, report, round, sample, outdir, root, spec.html);
  } catch (error) {
    if (config.compare && error?.code === 'UNSUPPORTED') {
      row.status = 'unsupported';
      row.reason = error.message;
      row.comparable = false;
    } else {
      fail(row, stage, error);
    }
  } finally {
    if (clean) {
      if (original && dirname(outdir) !== app.root) checkOutputPath(app.root, dirname(outdir));
      rmSync(outdir, { force: true, recursive: true });
      if (backup) {
        renameSync(backup, outdir);
        rmSync(dirname(backup), { recursive: true });
      }
    }
  }
}

async function persistent(row, app, work, report, adapters) {
  const { config } = report;
  const outdir = join(work, row.tool);
  const options = adapterOptions(row, app, config, outdir);
  let instance;
  try {
    const start = config.trials && process.hrtime.bigint();
    instance = await adapters.warm(options);
    if (!instance) {
      row.reason = 'Persistent API not available';
      return;
    }
    if (config.trials) row.setupMs = Number(process.hrtime.bigint() - start) / 1e6;
    row.adaptations.push(...(instance.adaptations ?? []));
    for (let round = 0; round <= config.warmups + config.trials && !row.failure; round++) {
      const start = config.trials && process.hrtime.bigint();
      let failure = null;
      try {
        await instance.rebuild();
      } catch (error) {
        failure = String(error?.message ?? error);
      }
      const sample = { failure };
      if (config.trials) sample.ms = Number(process.hrtime.bigint() - start) / 1e6;
      await record(row, app, report, round, sample, outdir, work, instance.html);
    }
  } catch (error) {
    fail(row, instance ? 'compiler' : 'setup', error);
  } finally {
    try {
      await instance?.close();
    } catch (error) {
      fail(row, 'setup', error);
    }
    rmSync(outdir, { recursive: true, force: true });
  }
}

async function runApp(id, report) {
  const { config } = report;
  const rows = config.kind === 'prepare' ? [] : matrix(id, config);
  report.rows.push(...rows);
  const info = { id };
  report.projects.push(info);
  let app;
  try {
    app = await prepareApp(id, config.cache, config.current, config.compare);
    const { verify, edits, ...metadata } = app;
    Object.assign(info, metadata);
  } catch (error) {
    info.failure = String(error?.message ?? error);
    if (!rows.length) console.error(`${id} setup: ${info.failure}`);
    for (const row of rows) fail(row, 'setup', error);
    return;
  }
  if (config.kind === 'prepare') return;
  if (app.adaptedEntry) {
    const adapted = matrix(id, config, 'adapted');
    rows.push(...adapted);
    report.rows.push(...adapted);
  }
  let adapters;
  if (rows.some(row => row.tool !== 'original')) {
    try {
      adapters = await import('./tools/index.mjs');
      report.versions = selectedVersions(config, report.binaries, adapters.versions);
    } catch (error) {
      for (const row of rows.filter(row => row.tool !== 'original')) fail(row, 'setup', error);
    }
  }
  for (const row of rows) {
    if (row.tool === 'original') {
      if (!app.original) row.reason = 'No original build supplied';
    } else {
      row.adaptations = [...app.adaptations];
      if (row.pass === 'adapted') {
        row.adaptations.push('Used the separate adapted entry');
        if (!existsSync(app.adaptedEntry)) fail(row, 'setup', 'Missing adapted entry');
      }
      if (report.binaries[row.tool]?.failure) fail(row, 'setup', report.binaries[row.tool].failure);
    }
  }
  const work = mkdtempSync(join(config.cache, 'work-'));
  try {
    const groups = Map.groupBy(rows, row => `${row.pass}:${row.mode}:${row.lane}`);
    for (const batch of groups.values()) {
      const group = shuffle(batch.filter(row => !row.reason && !row.failure), config.seed);
      if (batch[0].lane === 'persistent') {
        for (const row of group) {
          const processRow = rows.find(other => other.lane === 'process' && other.pass === row.pass &&
            other.mode === row.mode && other.tool === row.tool);
          if (processRow?.failure) row.reason = 'Process build did not pass';
          else await persistent(row, app, work, report, adapters);
        }
        continue;
      }
      for (let round = 0; round <= config.warmups + config.trials; round++) {
        for (let index = 0; index < group.length; index++) {
          const row = group[(index + round) % group.length];
          if (!row.failure && row.status !== 'unsupported') await build(row, app, work, report, round, adapters?.command);
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true });
  }
}

async function main() {
  const config = options('run');
  if (!config) return;
  if (config.kind !== 'prepare' && !matrix(config.apps[0], config).length) {
    throw new Error('No matching builds. The original lane uses tool original and mode production.');
  }
  const report = {
    started: new Date().toISOString(), config, meter: config.trials ? meter : null, invocations: 0,
    machine: { os: platform(), kernel: release(), arch: arch(), cpu: cpus()[0]?.model,
      logicalCPUs: cpus().length, memoryBytes: totalmem(), node: process.version,
      zlib: process.versions.zlib, brotli: process.versions.brotli },
    binaries: selectedBinaries(config), projects: [], rows: [],
  };
  for (const id of config.apps) {
    console.log(`${config.kind}: ${id}`);
    await runApp(id, report);
    save(report);
  }
  console.log(config.output);
  if (report.projects.some(project => project.failure) || report.rows.some(row => row.failure)) process.exitCode = 1;
}

if (import.meta.main) await main();
