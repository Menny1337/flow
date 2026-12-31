import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import project from '../../package.json' with { type: 'json' };
import { project as monaco, verify as verifyMonaco } from './apps/monaco/index.mjs';
import { launchChrome, verifyOutput } from './browser.mjs';
import { copyPublic, resources, sizes, snapshot, supplemental } from './build.mjs';
import { summarize } from './report.mjs';
import { checkCache, options, prepareApp, shuffle } from './run.mjs';
import { command } from './tools/index.mjs';

function temp(t) {
  const cache = join(import.meta.dirname, '.cache');
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, 'test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, id) {
  const dir = temp(t);
  for (const name of ['run.mjs', 'browser.mjs', 'build.mjs', 'report.mjs']) {
    copyFileSync(join(import.meta.dirname, name), join(dir, name));
  }
  mkdirSync(join(dir, 'apps', id), { recursive: true });
  mkdirSync(join(dir, 'tools'));
  const cache = mkdtempSync(join(tmpdir(), 'realbench-fixture-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const output = join(dir, 'sample.json');
  const args = [join(dir, 'run.mjs'), '--cache', cache, '--apps', id, '--output', output];
  return { dir, output, args };
}

test('current public assets can join the output but cannot replace files or follow symlinks', t => {
  const root = temp(t);
  const out = join(root, 'dist');
  mkdirSync(out);
  mkdirSync(join(root, 'static/languages'), { recursive: true });
  writeFileSync(join(root, 'static/languages/en.json'), '[]');
  copyPublic(root, 'static', out);
  assert.equal(readFileSync(join(out, 'languages/en.json'), 'utf8'), '[]');
  assert.throws(() => copyPublic(root, 'static', out), /conflicts/);
  symlinkSync(out, join(root, 'static/link'));
  assert.throws(() => copyPublic(root, 'static', join(root, 'other')), /Not a plain public asset/);
});

test('cache checks both direct and symlinked ancestors, not the app install', t => {
  const dir = mkdtempSync(join(tmpdir(), 'realbench-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'clean/apps/todomvc/node_modules'), { recursive: true });
  assert.equal(checkCache(join(dir, 'clean')), join(dir, 'clean'));
  mkdirSync(join(dir, 'parent/node_modules'), { recursive: true });
  symlinkSync(join(dir, 'parent'), join(dir, 'link'));
  for (const path of ['parent', 'link']) {
    assert.throws(() => checkCache(join(dir, path, 'cache')), /ancestor .*node_modules/);
  }
});

test('both workflows require explicit trials and keep historical inputs separate', () => {
  for (const script of ['run', 'incremental']) {
    for (const args of [[], ['--smoke']]) {
      const config = options(script, args);
      assert.deepEqual(config.tools, ['flow']);
      assert.equal(config.warmups, 0);
      assert.equal(config.trials, 0);
      assert.match(config.output, /-check\.json$/);
      assert.notEqual(config.flow, config.vein06);
    }
    assert.equal(options(script, ['--historical']).trials, 0);
    const historical = options(script, ['--historical', '--trials', '20']);
    assert.equal(historical.trials, 20);
    assert.equal(historical.warmups, 2);
    assert.ok(historical.tools.includes('vein05') && historical.tools.includes('vein06'));
    assert.ok(!historical.tools.includes('flow'));
    assert.throws(() => options(script, ['--tools', 'flow,vein06']), /separately/);
    assert.throws(() => options(script, ['--smoke', '--trials', '20']), /Choose/);
    const comparison = options(script, ['--compare']);
    assert.deepEqual(comparison.tools, ['flow', 'esbuild', 'rolldown', 'rspack', 'vite', 'bun']);
    assert.equal(comparison.trials, 0);
    const subset = options(script, ['--compare', '--tools', 'vite', '--trials', '2']);
    assert.ok(subset.current);
    assert.equal(subset.trials, 2);
    assert.equal(subset.warmups, 2);
    assert.throws(() => options(script, ['--compare', '--historical']), /current inputs/);
    assert.throws(() => options(script, ['--compare', '--tools', 'vein06']), /subset/);
  }
  assert.throws(() => options('run', ['--compare', '--lanes', 'persistent']), /subset/);
});

test('Monaco extends current Flow builds without changing the eight-app baselines', async () => {
  const baseline = ['todomvc', 'svgomg', 'takenote', 'p5', 'monkeytype', 'excalidraw', 'memos', 'actual'];
  assert.deepEqual(options('run', []).apps, [...baseline, 'monaco']);
  assert.deepEqual(options('run', ['--prepare', '--apps', 'monaco']).apps, ['monaco']);
  assert.deepEqual(options('incremental', []).apps, baseline);
  for (const script of ['run', 'incremental']) {
    for (const args of [['--historical'], ['--tools', 'vein06'], ['--compare']]) {
      assert.deepEqual(options(script, args).apps, baseline);
    }
    assert.throws(() => options(script, ['--historical', '--apps', 'monaco']), /subset/);
  }
  await assert.rejects(prepareApp('monaco', undefined, false), /No historical inputs/);
  await assert.rejects(command({ project: monaco, current: true, compare: true, mode: 'development',
    tool: 'esbuild', root: import.meta.dirname }), { code: 'UNSUPPORTED' });
});

test('Monaco rejects a production map that has no editor sources', async () => {
  const files = new Map([['bundle.js.map', JSON.stringify({ version: 3, mappings: 'AAAA', sources: ['main.js'] })]]);
  await assert.rejects(verifyMonaco({ mode: 'production', files }), /editor\.api\.js/);
});

test('comparison uses original entries, shared public assets and mode-specific settings without a Flow binary', t => {
  const { dir, output, args } = fixture(t, 'todomvc');
  writeFileSync(join(dir, 'apps/todomvc/index.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export const project = { id: 'todomvc', repo: 'fixture', ref: 'a'.repeat(40), entry: 'main.js' };
    export async function prepare({ root, current }) {
      if (!current) throw new Error('Historical inputs');
      mkdirSync(root + '/public');
      writeFileSync(root + '/public/check.js', 'document.title = "verified"');
      writeFileSync(root + '/main.js', '');
      return { adaptedEntry: 'sibling.jsx', publicDir: 'public', defines: { FLAG: 'true' },
        flowArgs: ['dev'], productionFlowArgs: ['prod'] };
    }
    export async function verify({ page, url, mode, files }) {
      if (!['development', 'production'].includes(mode) || !files.has('check.js')) throw new Error('Missing build context');
      await page.goto(url);
      if (await page.title() !== 'verified') throw new Error('Missing public asset');
    }
  `);
  writeFileSync(join(dir, 'tools/index.mjs'), `
    export const versions = { esbuild: 'test', bun: 'test' };
    export async function command({ tool, current, compare, entry, project, outdir, mode, flowArgs, defines }) {
      if (!compare || !current || !entry.endsWith('/' + project.entry) ||
          defines.FLAG !== 'true' || defines['process.env.NODE_ENV'] !== JSON.stringify(mode) ||
          flowArgs[0] !== (mode === 'production' ? 'prod' : 'dev')) throw new Error('Inputs differ');
      if (tool === 'bun') throw Object.assign(new Error('Unsupported transform'), { code: 'UNSUPPORTED' });
      return { cmd: process.execPath, args: ['-e',
        'const fs=require("fs");fs.mkdirSync(process.argv[1]);fs.writeFileSync(process.argv[1]+"/index.html",process.argv[2])',
        outdir, '<script src="/check.js"></script>'],
        execution: 'api', comparable: false, reason: 'Different loader' };
    }
  `);
  const run = spawnSync(process.execPath, [...args, '--compare', '--tools', 'bun,esbuild'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { rows, versions, invocations } = JSON.parse(readFileSync(output));
  assert.equal(rows.length, 4);
  assert.equal(invocations, 2);
  assert.deepEqual(versions, { bun: 'test', esbuild: 'test' });
  for (const row of rows) {
    assert.equal(row.pass, 'raw');
    assert.equal(row.comparable, false);
    assert.equal(row.rank, null);
    if (row.tool === 'bun') assert.equal(row.status, 'unsupported');
    else {
      assert.equal(row.execution, 'api');
      assert.equal(row.outputs[0].verification.failure, null);
      assert.equal(row.reason, 'Different loader');
    }
  }
});

test('one untimed current build uses a separate cache, binary metadata and current-only arguments', t => {
  const { dir, output, args } = fixture(t, 'svgomg');
  for (const file of ['index.mjs', 'package.json']) {
    copyFileSync(join(import.meta.dirname, 'tools', file), join(dir, 'tools', file));
  }
  writeFileSync(join(dir, 'apps/svgomg/index.mjs'), `
    import { writeFileSync } from 'node:fs';
    export const project = { id: 'svgomg', repo: 'fixture', ref: 'a'.repeat(40), entry: 'main.js' };
    export async function prepare({ root, current }) {
      if (current !== root.endsWith('/current/apps/svgomg')) throw new Error('wrong inputs');
      writeFileSync(root + '/main.js', '');
      return { flowArgs: ['--virtual', 'virtual:id=local.js', '--virtual', 'virtual:other=b.js'] };
    }
    export async function verify({ page, url }) { await page.goto(url); }
  `);
  const flow = join(dir, 'test-cli.mjs');
  const frozen = join(dir, 'frozen.mjs');
  const currentVersion = `flow ${project.version}`;
  writeFileSync(flow, `#!${process.execPath}
    import { mkdirSync, writeFileSync } from 'node:fs';
    if (process.argv[2] === '--version') console.log(process.argv[1].endsWith('/frozen.mjs') ? 'vein 0.6.0' : '${currentVersion}');
    else {
      const current = process.cwd().endsWith('/current/apps/svgomg');
      const path = current && ['darwin', 'linux'].includes(process.platform) ? '/bin:/usr/bin' : '';
      if (process.env.PATH !== path || Boolean(process.env.FLOW_SASS) !== current ||
          process.argv.filter(arg => arg === '--virtual').length !== (current ? 2 : 0)) process.exit(2);
      const out = process.argv[process.argv.indexOf('--outdir') + 1];
      mkdirSync(out);
      writeFileSync(out + '/index.html', '<title>OK</title>');
    }
  `, { mode: 0o755 });
  copyFileSync(flow, frozen);
  args.push('--modes', 'development');
  for (const current of [true, false]) {
    const flags = current ? ['--flow', flow] : ['--tools', 'vein06', '--vein06', frozen];
    const result = spawnSync(process.execPath, [...args, ...flags], {
      encoding: 'utf8', env: { ...process.env, PATH: '/not-inherited', FLOW_SASS: process.execPath },
    });
    assert.equal(result.status, 0, result.stderr);
    const { rows, binaries, invocations } = JSON.parse(readFileSync(output));
    assert.equal(invocations, 1);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.tool, current ? 'flow' : 'vein06');
    assert.equal(binaries[row.tool].version, current ? currentVersion : 'vein 0.6.0');
    assert.equal(binaries[row.tool].ref === null, current);
    assert.match(binaries[row.tool].sha256, /^[a-f0-9]{64}$/);
    assert.equal(row.samples[0].ms, undefined);
    assert.equal(row.summary, null);
    assert.equal(row.rank, null);
    assert.equal(row.outputs[0].verification.interactionPassed, true);
    assert.doesNotMatch(readFileSync(join(dir, 'sample.md'), 'utf8'), /Rank|p95|Median/);
  }
});

test('hashes paths and contents; sizes count each requested file once and keep unused chunks separate', t => {
  const dir = temp(t);
  writeFileSync(join(dir, 'bundle.js'), 'ok');
  writeFileSync(join(dir, 'lazy.mjs'), 'later');
  writeFileSync(join(dir, 'a.css'), 'a{}');
  writeFileSync(join(dir, 'blob.bin'), '1234');
  const { files, sha256 } = snapshot(dir);
  const bytes = sizes(files, new Set(['bundle.js']), new Set(['bundle.js', 'lazy.mjs']));
  assert.equal(bytes.diskBytes, 14);
  assert.equal(bytes.total.js.files, 2);
  assert.equal(bytes.initial.js.raw, 2);
  assert.equal(bytes.lazy.js.raw, 5);
  assert.equal(bytes.unobserved.css.raw, 3);
  assert.equal(bytes.total.js.gzip, bytes.initial.js.gzip + bytes.lazy.js.gzip);
  assert.ok(bytes.total.css.brotli > 0);
  assert.equal(snapshot(dir).sha256, sha256);
  writeFileSync(join(dir, 'blob.bin'), '4321');
  assert.notEqual(snapshot(dir).sha256, sha256);
  assert.throws(() => snapshot(dir, '../index.html'), /outside/);
});

test('output and supplemental trees reject symlinks and never replace emitted assets', t => {
  const root = temp(t);
  const dir = join(root, 'static');
  mkdirSync(dir);
  for (const name of ['index.html', 'bundle.js', 'worker.js', 'style.css', 'notes.txt']) {
    writeFileSync(join(dir, name), 'stub');
  }
  const emitted = new Map([['bundle.js', 'original']]);
  assert.deepEqual([...supplemental(root, 'static', emitted).keys()], ['style.css', 'worker.js']);
  assert.throws(() => supplemental(root, '.', emitted), /outside/);
  symlinkSync(root, join(dir, 'outside'));
  assert.throws(() => snapshot(dir), /plain output file/);
  assert.throws(() => supplemental(root, 'static', emitted), /plain output file/);
});

test('uses measured trials only and ranks verified repeatable peers within the same class', () => {
  const samples = [99, 98, 97, ...Array.from({ length: 20 }, (_, i) => 20 - i)]
    .map((ms, round) => ({ round, ms, sha256: 'one', cpuMs: null, peakRssBytes: null }));
  const passed = { verification: { failure: null } };
  const row = { id: 'demo', lane: 'process', pass: 'raw', status: 'native', samples, outputs: [passed] };
  const rows = [row, { ...row, samples: samples.map(s => ({ ...s, ms: s.ms * 2 })) },
    { ...row, status: 'adapted' }, { ...row, pass: 'adapted' }, { ...row, status: 'partial' },
    { ...row, outputs: [{ verification: { failure: 'bad' } }] }, { ...row, outputs: [passed, passed] },
    { ...row, pageOnly: true }, { ...row, lane: 'original' }, { ...row, samples: samples.slice(1, 8) }];
  summarize(rows, { warmups: 2, trials: 20 });
  assert.deepEqual(rows.map(r => r.rank), [1, 2, null, null, null, null, null, null, null, null]);
  assert.equal(row.summary.firstMs, 99);
  assert.equal(row.summary.medianMs, 10.5);
  assert.equal(row.summary.p95Ms, 19);
  assert.equal(row.summary.medianCpuMs, null);
  assert.equal(rows[5].summary, null);
  assert.equal(rows[6].deterministic, false);
  const comparison = [true, true, false, undefined].map(comparable => ({ ...row, comparable, samples: samples.slice(0, 5) }));
  summarize(comparison, { compare: true, warmups: 2, trials: 2 });
  assert.deepEqual(comparison.map(r => r.rank), [1, 2, null, null]);
  assert.equal(comparison[2].summary.trials, 2);
  assert.deepEqual(shuffle(rows, 1), shuffle(rows, 1));
  assert.notDeepEqual(shuffle(rows, 1), shuffle(rows, 2));
});

test('resource units are bytes and milliseconds, unavailable data stays null', () => {
  assert.deepEqual(resources('real 0.3\nuser 0.11\nsys 0.05\n  1512  maximum resident set size', 'bsd'),
    { cpuMs: 160, peakRssBytes: 1512 });
  assert.deepEqual(resources('REALBENCH 0.12 0.03 100', 'gnu'), { cpuMs: 150, peakRssBytes: 102400 });
  assert.deepEqual(resources('', null), { cpuMs: null, peakRssBytes: null });
});

test('Chrome records successful interaction separately from delayed application errors', async t => {
  const browser = await launchChrome();
  t.after(() => browser.close());
  const files = new Map([['index.html', '<button>Ready</button>']]);
  const result = await verifyOutput(browser, files, 'index.html', async ({ page, url }) => {
    await page.goto(url);
    await page.getByRole('button').click();
    await page.evaluate(() => { setTimeout(() => { throw new Error('late configuration error'); }, 250); });
  }, 'fixture');
  assert.equal(result.interactionPassed, true);
  assert.match(result.failure, /late configuration error/);
});

test('Chrome separates blocked requests and failed assets, and limits SPA rules and headers to each app', async t => {
  const browser = await launchChrome();
  t.after(() => browser.close());
  const files = new Map([
    ['index.html', '<button>Load</button><script src="/bundle.js"></script>'],
    ['bundle.js', 'document.querySelector("button").onclick = () => import("./lazy.js")'],
    ['lazy.js', 'document.title = "ready"'],
    ['app.wasm', Buffer.from([0])], ['present', 'asset'],
  ]);
  for (const id of ['actual', 'takenote']) {
    const result = await verifyOutput(browser, files, 'index.html', async ({ page, url }) => {
      const response = await page.goto(url + (id === 'takenote' ? 'app' : 'account/needs-bootstrap'));
      assert.equal(response.status(), 200);
      assert.equal(await page.evaluate(() => crossOriginIsolated), id === 'actual');
      assert.equal(await page.evaluate(() => navigator.userAgent === 'playwright'), id === 'actual');
      assert.equal(await page.evaluate(() => fetch('/app').then(r => r.status)), id === 'actual' ? 200 : 404);
      assert.equal(await page.evaluate(() => fetch('/missing.js').then(r => r.status)), 404);
      assert.equal(await page.evaluate(() => fetch('/present').then(r => r.text())), 'asset');
      assert.equal(await page.evaluate(() => fetch('/app.wasm').then(r => r.headers.get('content-type'))), 'application/wasm');
      assert.equal(await page.evaluate(() => fetch('/%2E%2E%2Fprivate').then(r => r.status)), 404);
      assert.equal(await page.evaluate(() => fetch('https://example.invalid/').then(() => false, () => true)), true);
      await page.getByRole('button').click();
      await page.waitForFunction(() => document.title === 'ready');
    }, id);
    assert.equal(result.failure, null);
    assert.ok(result.initial.has('bundle.js'));
    assert.ok(result.lazy.has('lazy.js'));
    assert.deepEqual(result.blockedOrigins, ['https://example.invalid']);
    assert.ok(result.networkErrors.includes('404 fetch /missing.js'));
    assert.deepEqual(result.missingAssets, []);
  }
  const broken = await verifyOutput(browser, new Map([['index.html', '<script src="/missing.js"></script>']]),
    'index.html', ({ page, url }) => page.goto(url), 'takenote');
  assert.match(broken.failure, /Missing required assets/);
  assert.deepEqual(broken.missingAssets, ['404 script /missing.js']);
});

test('explicit trials check repeatability and catch a failed persistent rebuild', t => {
  const { dir, output, args } = fixture(t, 'todomvc');
  writeFileSync(join(dir, 'apps/todomvc/index.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export const project = { id: 'todomvc', repo: 'fixture', ref: 'a'.repeat(40), entry: 'app.js' };
    export async function prepare({ root }) {
      for (const name of ['app.js', 'app.jsx']) writeFileSync(root + '/' + name, '');
      writeFileSync(root + '/template.html', '<button>Go</button><script type="module" src="app.js"></script>');
      mkdirSync(root + '/web/dist', {recursive: true});
      writeFileSync(root + '/web/dist/keep', 'previous');
      return { adaptedEntry: 'app.jsx', html: 'template.html', original: {
        cmd: process.execPath, cwd: 'web', outdir: 'dist',
        args: ['-e', 'require("fs").mkdirSync("dist");require("fs").writeFileSync("dist/index.html","<button>Go</button>")']
      }};
    }
    export async function verify({ page, url }) {
      await page.goto(url);
      if (await page.locator('script[src="app.js"]').count()) throw new Error('source script');
      await page.getByRole('button', { name: 'Go' }).click();
    }
  `);
  writeFileSync(join(dir, 'tools/index.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export const versions = { esbuild: 'fixture' };
    export async function command({ tool, entry, outdir }) {
      if (tool === 'vite') throw new Error('unavailable');
      const ok = entry.endsWith('.jsx');
      return {cmd: process.execPath, args: ['-e', ok
        ? 'const fs=require("fs");fs.mkdirSync(process.argv[1]);fs.writeFileSync(process.argv[1]+"/bundle.js","")'
        : 'process.exit(7)', outdir]};
    }
    export async function warm({ outdir }) {
      mkdirSync(outdir);
      let n = 0;
      return {
        async rebuild() {
          writeFileSync(outdir + '/bundle.js', n++ ? 'throw new Error("broken repeat")' : '');
        },
        async close() { writeFileSync(outdir + '/closed', ''); }
      };
    }
  `);
  args.push('--modes', 'production', '--tools', 'esbuild,vite,original');
  const prepare = spawnSync(process.execPath, [...args, '--prepare'], { encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  const run = spawnSync(process.execPath, [...args, '--trials', '1'], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  const { projects, rows } = JSON.parse(readFileSync(output));
  assert.equal(readFileSync(join(projects[0].root, 'web/dist/keep'), 'utf8'), 'previous');
  const find = (pass, lane, tool = 'esbuild') => rows.find(r => r.pass === pass && r.lane === lane && r.tool === tool);
  assert.equal(find('raw', 'process').failure.stage, 'compiler');
  assert.equal(find('raw', 'process').samples.length, 1);
  assert.equal(find('raw', 'process', 'vite').failure.stage, 'setup');
  assert.equal(find('raw', 'persistent').status, 'not measured');
  assert.equal(find('adapted', 'process').status, 'adapted', run.stderr);
  assert.equal(find('adapted', 'process').deterministic, true);
  assert.equal(find('adapted', 'persistent').failure.stage, 'runtime');
  assert.match(find('adapted', 'persistent').failure.message, /broken repeat/);
  assert.equal(find('adapted', 'persistent').deterministic, false);
  assert.equal(find('original', 'original', 'original').status, 'native');
  assert.equal(find('adapted', 'persistent').summary, null);
  assert.match(readFileSync(join(dir, 'sample.md'), 'utf8'), /Low sample count/);
});

test('synthetic full run rotates tools and never ranks a supplemental page as a complete build', t => {
  const { dir, output, args } = fixture(t, 'svgomg');
  writeFileSync(join(dir, 'apps/svgomg/index.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export const project = { id: 'svgomg', repo: 'fixture', ref: 'b'.repeat(40), entry: 'main.js' };
    export async function prepare({ root }) {
      mkdirSync(root + '/static');
      writeFileSync(root + '/static/worker.js', 'document.title="ready"');
      writeFileSync(root + '/main.js', '');
      return { staticDir: 'static' };
    }
    export async function verify({ page, url }) {
      await page.goto(url);
      if (await page.title() !== 'ready') throw new Error('missing worker');
    }
  `);
  writeFileSync(join(dir, 'tools/index.mjs'), `
    export async function command({ tool, outdir }) {
      const html = tool === 'vite' ? '<title>ready</title>' : '<script src="worker.js"></script>';
      return { cmd: process.execPath, args: ['-e',
        'const fs=require("fs");fs.mkdirSync(process.argv[1]);fs.writeFileSync(process.argv[1]+"/index.html",process.argv[2])',
        outdir, html] };
    }
  `);
  args.push('--tools', 'esbuild,vite', '--modes', 'development', '--lanes', 'process', '--trials', '1');
  const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const { rows: [page, complete] } = JSON.parse(readFileSync(output));
  assert.equal(page.samples.length, 4);
  assert.equal(page.samples[0].order % 2, page.samples[2].order % 2);
  assert.notEqual(page.samples[0].order % 2, page.samples[1].order % 2);
  assert.equal(page.summary.medianMs, page.samples[3].ms);
  assert.ok(page.summary.lowSampleCount);
  assert.equal(page.outputs[0].verification.failure, 'missing worker');
  assert.equal(page.outputs[0].supplement.verification.failure, null);
  assert.ok(page.outputs[0].supplement.bytes.total.js.raw > 0);
  assert.equal(page.outputs[0].bytes.total.js.raw, 0);
  assert.equal(page.rank, null);
  assert.equal(complete.rank, null);
});
