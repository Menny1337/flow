import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { project as monaco } from './apps/monaco/index.mjs';
import { isolatedPage, launchChrome } from './browser.mjs';
import { measureIncremental, startFlow } from './incremental.mjs';

let browser;
before(async () => { browser = await launchChrome(); });
after(() => browser?.close());

const edit = { kind: 'leaf', file: 'label.js', from: 'old label', to: 'new label',
  selector: '#label', expectedText: 'new label' };

function fixture(t, hot) {
  const root = mkdtempSync(join(tmpdir(), 'flow-edit-test-'));
  const entry = join(root, 'main.js');
  const html = join(root, 'template.html');
  const source = `document.querySelector('#label').textContent = 'old label';\n` +
    (hot ? 'if (import.meta.hot) import.meta.hot.accept();' : '');
  writeFileSync(entry, `import './label.js'; document.querySelector('button').onclick = () => window.clicked = true;`);
  writeFileSync(html, '<!doctype html><body><button>Click</button><p id="label"></p></body>');
  writeFileSync(join(root, edit.file), source);
  let copy;
  t.after(() => {
    try {
      assert.equal(readFileSync(join(root, edit.file), 'utf8'), source);
      if (copy) assert(!existsSync(copy), 'Disposable app not cleaned up');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return {
    browser, root, prepared: { entry, html }, tool: process.env.VEIN06 ? 'vein06' : 'flow',
    trials: 2, warmups: 1, timeoutMs: 4000,
    openPage: isolatedPage,
    app: {
      project: { id: 'local' }, edits: [edit],
      async verify({ page, url }) {
        await page.goto(url);
        assert.equal(await page.locator('#label').innerText(), 'old label');
      },
      async seedState({ page }) { await page.locator('button').click(); return true; },
      async checkState({ page, state }) { return page.evaluate(value => window.clicked === value, state); },
    },
    async startDev(options) {
      copy = options.root;
      assert.notEqual(root, copy);
      assert.equal(options.prepared.html, 'template.html');
      const binary = options.tool === 'vein06' ? process.env.VEIN06 : resolve(import.meta.dirname, '../../build/flow');
      return startFlow({ ...options, binary });
    },
  };
}

test('explicit Monaco live checks do not start a server or score a build as an edit', async () => {
  const result = await measureIncremental({ tool: 'flow', app: { project: monaco }, prepared: { compare: true } });
  assert.equal(result.status, 'unsupported');
  assert.equal(result.comparable, false);
  assert.ok(result.edits.every(edit => edit.status === 'unsupported'));
  assert.equal(result.recovery.status, 'unsupported');
});

test('only the current dev command receives virtual modules and an absolute Sass executable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'flow-dev-flags-'));
  const previous = process.env.FLOW_SASS;
  t.after(() => {
    if (previous == null) delete process.env.FLOW_SASS;
    else process.env.FLOW_SASS = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const binary = join(root, 'fixture.mjs');
  writeFileSync(binary, `#!${process.execPath}
    import { createServer } from 'node:http';
    import { writeFileSync } from 'node:fs';
    writeFileSync('invocation.json', JSON.stringify({ args: process.argv.slice(2), env: process.env }));
    const server = createServer((req, res) => {
      writeFileSync('status-path', req.url);
      res.end('{}');
    });
    server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + '/'));
  `, { mode: 0o755 });
  const prepared = { entry: 'app.js', aliases: { '@': 'src', '@resources': 'src/resources' },
    flowArgs: ['--virtual', 'virtual:x=x.js', '--virtual', 'virtual:y=y.js'],
    devArgs: ['--isolate'] };
  for (const [tool, sass] of [['flow', false], ['flow', true], ['vein05', true], ['vein06', true]]) {
    if (sass) process.env.FLOW_SASS = process.execPath;
    else delete process.env.FLOW_SASS;
    const server = await startFlow({ root, prepared, binary, tool });
    await server.close();
    const { args, env } = JSON.parse(readFileSync(join(root, 'invocation.json')));
    assert.equal(readFileSync(join(root, 'status-path'), 'utf8'), tool === 'flow' ? '/__flow' : '/__vein');
    const launcher = tool === 'flow' && sass;
    assert.equal(env.PATH, launcher && ['darwin', 'linux'].includes(process.platform) ? '/bin:/usr/bin' : '');
    assert.equal(env.FLOW_SASS, launcher ? process.execPath : undefined);
    assert.equal(env.HOME, undefined);
    if (tool === 'flow') assert.deepEqual(args.slice(-9), [
      '--alias', `@=${root}/src`, '--alias', `@resources=${root}/src/resources`, ...prepared.flowArgs, '--isolate',
    ]);
    else assert.ok(!args.includes('--alias') && !args.includes('--virtual') && !args.includes('--isolate'));
  }
  process.env.FLOW_SASS = 'relative/sass';
  await assert.rejects(startFlow({ root, prepared, binary, tool: 'flow' }), /absolute executable/);
});

test('current Flow checks each edit once without timing and still exercises recovery', async t => {
  const config = fixture(t, true);
  delete config.trials;
  delete config.warmups;
  config.tool = 'flow';
  config.prepared.compare = true;
  config.app.edits = ['leaf', 'shared', 'entry'].map(kind => ({ ...edit, kind }));
  const result = await measureIncremental(config);
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.comparable, true);
  assert.equal(result.startupMs, undefined);
  for (const row of result.edits) {
    assert.deepEqual(row.samples, [{ document: 'same', state: 'retained' }]);
    assert.equal(row.summary, undefined);
  }
  assert.equal(result.recovery.status, 'passed');
});

test('accepted edits update visible text, keep state and recover from a syntax error', async t => {
  const result = await measureIncremental(fixture(t, true));
  const [leaf, shared, entry] = result.edits;
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(leaf.samples.length, 3);
  assert.equal(leaf.summary.count, 2);
  assert.equal(leaf.summary.reloads, 0);
  assert.equal(leaf.summary.retained, 2);
  assert(leaf.summary.p95Ms >= leaf.summary.medianMs && leaf.summary.minMs > 0);
  assert.equal(shared.status, 'unsupported');
  assert.equal(entry.status, 'unsupported');
  assert.deepEqual(result.recovery, { status: 'passed', mode: 'automatic', evidence: 'overlay' });
});

test('a page reload is not a retained update, even with a successful rebuild', async t => {
  const config = fixture(t, false);
  config.app.project.id = 'actual';
  const verify = config.app.verify;
  config.app.verify = async ({ page, url }) => {
    await verify({ page, url });
    assert.equal(await page.evaluate(() => navigator.userAgent), 'playwright');
  };
  const result = await measureIncremental({ ...config, trials: 1, warmups: 0 });
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(result.edits[0].summary.reloads, 1);
  assert.equal(result.edits[0].summary.lost, 1);
});

test('a disconnected client needs a manual reload, and no diagnostic means no recovery claim', async t => {
  for (const diagnostics of [true, false]) {
    const config = fixture(t, false);
    let pages = 0;
    const result = await measureIncremental({
      ...config, trials: 1, warmups: 0, timeoutMs: 1500,
      async openPage(browser, url) {
        const page = await config.openPage(browser, url);
        // Disconnect only the recovery page, after verification and the valid edit.
        if (++pages === 3) await page.route(/\/__(?:flow|vein)(?:\/|$)/, route => route.abort());
        return page;
      },
      async startDev(options) {
        const server = await config.startDev(options);
        const statusPath = config.tool === 'flow' ? '__flow' : '__vein';
        if (diagnostics) server.diagnostics = async () => (await (await fetch(server.url + statusPath)).json()).error;
        return server;
      },
    });
    assert.equal(result.status, 'passed', JSON.stringify(result));
    if (diagnostics) {
      assert.deepEqual(result.recovery, { status: 'passed', mode: 'manual-reload', evidence: 'server' });
    } else {
      assert.equal(result.recovery.status, 'unobserved');
      assert.equal(result.recovery.mode, undefined);
    }
  }
});

test('only the adapted lane edits the byte-identical JSX sibling', async t => {
  const config = fixture(t, false);
  config.prepared.entry = join(config.root, 'label.js');
  config.prepared.adaptedEntry = join(config.root, 'label.jsx');
  const original = readFileSync(config.prepared.entry);
  writeFileSync(config.prepared.adaptedEntry, original);
  config.app.edits = [{ ...edit, kind: 'entry' }];
  delete config.app.seedState;
  delete config.app.checkState;
  for (const variant of ['raw', 'adapted']) {
    const result = await measureIncremental({ ...config, variant, trials: 1, warmups: 0 });
    assert.equal(result.status, 'passed', JSON.stringify(result));
    assert.equal(result.variant, variant);
    assert.equal(result.edits[2].file, variant === 'raw' ? 'label.js' : 'label.jsx');
    assert.equal(result.edits[2].summary.unmeasured, 1);
    assert.deepEqual(readFileSync(config.prepared.adaptedEntry), original);
  }
});

test('a rebuild without visible text never gets a score', async t => {
  const config = fixture(t, false);
  config.app.edits = [{ ...edit, expectedText: 'not on screen' }];
  const result = await measureIncremental({ ...config, timeoutMs: 1000 });
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.match(result.edits[0].reason, /timeout/i);
  assert(result.edits.every(row => !row.summary));
});

test('an unsuccessful state setup is not scored as state loss', async t => {
  const config = fixture(t, true);
  config.app.checkState = async () => false;
  const result = await measureIncremental(config);
  assert.equal(result.status, 'failed');
  assert.match(result.edits[0].reason, /initial app state/);
  assert.deepEqual(result.edits[0].samples, []);
});

test('a symlink back to the pristine tree prevents server startup', async t => {
  const config = fixture(t, false);
  symlinkSync(config.prepared.entry, join(config.root, 'outside.js'));
  const result = await measureIncremental(config);
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.match(result.reason, /outside app/i);
  assert.equal(result.startupMs, undefined);
});

test('current dev checks reject public assets that conflict with generated bundles', async t => {
  const config = fixture(t, false);
  config.prepared.publicDir = 'public';
  mkdirSync(join(config.root, 'public'));
  writeFileSync(join(config.root, 'public/bundle.js'), 'throw new Error("stale")');
  const result = await measureIncremental({ ...config, tool: 'flow', trials: 0, warmups: 0 });
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Public asset conflicts with build output/);
});

test('current dev checks reject missing styles even after the interaction succeeds', async t => {
  const config = fixture(t, false);
  writeFileSync(config.prepared.html, '<link rel="stylesheet" href="/missing.css"><button>Click</button><p id="label"></p>');
  const result = await measureIncremental({ ...config, tool: 'flow', trials: 0, warmups: 0 });
  assert.equal(result.interactionPassed, true);
  assert.equal(result.status, 'failed');
  assert.match(result.reason, /Missing required assets: (404|net::ERR_ABORTED) stylesheet \/missing.css/);
});

test('current checks verify dev interaction even if an app has no edit fixtures', async t => {
  const config = fixture(t, false);
  config.app.edits = [];
  const result = await measureIncremental({ ...config, tool: 'flow', trials: 0, warmups: 0 });
  assert.equal(result.verified, true, result.reason);
  assert.equal(result.status, 'unsupported');
  assert(result.edits.every(edit => edit.status === 'unsupported' && !edit.samples));
});

test('comparison validates dev assets for competitors and preserves the reason a live adapter cannot run', async t => {
  const config = fixture(t, false);
  config.prepared.compare = true;
  config.tool = 'vite';
  config.app.edits = [];
  writeFileSync(config.prepared.html, '<link rel="stylesheet" href="/missing.css"><button>Click</button><p id="label"></p>');
  const result = await measureIncremental({ ...config, async startDev(options) {
    assert.equal(options.prepared.defines['process.env.NODE_ENV'], '"development"');
    return { ...await config.startDev(options), adaptations: ['fixture'],
      comparable: false, reason: 'Workers only build at startup' };
  } });
  assert.equal(result.phase, 'runtime');
  assert.equal(result.comparable, false);
  assert.equal(result.comparisonReason, 'Workers only build at startup');
  assert.match(result.reason, /missing.css/);
  assert.ok(result.adaptations.includes('fixture'));
  const unsupported = await measureIncremental({ ...config, async startDev() {
    throw Object.assign(new Error('No live adapter'), { code: 'UNSUPPORTED' });
  } });
  assert.equal(unsupported.status, 'unsupported');
  assert.equal(unsupported.reason, 'No live adapter');
  assert.ok(unsupported.edits.every(row => row.status === 'unsupported' && !row.samples));
});

test('unsupported tools and missing edits cannot earn zero-time results', async () => {
  const app = { project: { id: 'local' }, edits: [] };
  const missing = await measureIncremental({ app, tool: 'vein06' });
  const original = await measureIncremental({ app: { ...app, edits: [edit] }, tool: 'original' });
  for (const row of [missing, original]) {
    assert.equal(row.status, 'unsupported');
    assert(row.edits.every(edit => edit.status === 'unsupported' && !edit.summary));
  }
});
