import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

async function startDev(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'vein-native-dev-'));
  const out = join(dir, 'out');
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }

  const child = spawn(cli, ['dev', 'main.ts', '--outdir', out, '--port', '0'], {
    cwd: dir,
    env: { PATH: '' },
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
    assert.notEqual(result, 'timeout', `vein dev did not shut down cleanly\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.ok(
      (result.code === 0 && result.signal === null) || result.signal === 'SIGTERM',
      `Unexpected exit code=${result.code} signal=${result.signal}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
    return result;
  }

  t.after(async () => {
    try {
      if (!stopped) {
        child.kill('SIGTERM');
        await Promise.race([exited, delay(2000).then(() => { if (!stopped) child.kill('SIGKILL'); })]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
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
      finish(reject, new Error(`Timed out waiting for startup log\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 10_000);

    // Keep draining stdout for the lifetime of the server so rebuild logs never stall.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        const port = Number(match[1]);
        if (port > 0) finish(resolve, match[0]);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => finish(reject, err));
    exited.then(({ code, signal }) => {
      finish(reject, new Error(`vein dev exited early (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  const get = (path = '') => fetch(url + path);
  async function getState() {
    const res = await get('__vein');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/i);
    const state = await res.json();
    assert.equal(typeof state, 'object');
    assert.ok(state !== null && 'version' in state && 'error' in state, JSON.stringify(state));
    return state;
  }

  async function waitForState(predicate, description) {
    const deadline = Date.now() + 12_000;
    let last;
    while (Date.now() < deadline) {
      last = await getState();
      if (predicate(last)) return last;
      await delay(150);
    }
    assert.fail(`Timed out waiting for ${description}; last /__vein=${JSON.stringify(last)}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  }

  return {
    dir,
    out,
    url,
    get,
    getState,
    waitForState,
    edit: (name, content) => writeFile(join(dir, name), content),
    stop,
  };
}

test('native vein dev serves, detects dependency edits, bumps version and shuts down cleanly', { timeout: 25_000 }, async t => {
  const dev = await startDev(t, {
    'main.ts': `import { label } from './part';\nglobalThis.result = label;`,
    'part.ts': `export const label = 'dev_v1';`,
  });

  const initial = await dev.getState();
  assert.ok(!initial.error, JSON.stringify(initial));

  const index = await dev.get();
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') || '', /^text\/html/i);
  const html = await index.text();
  assert.match(html, /id="root"/);
  assert.match(html, /<script\b/i);
  assert.match(html, /\/__vein/);

  const js1 = await dev.get('bundle.js');
  assert.equal(js1.status, 200);
  assert.match(js1.headers.get('content-type') || '', /javascript/i);
  assert.match(await js1.text(), /dev_v1/);

  await dev.edit('part.ts', `export const label = 'dev_v2';`);
  const next = await dev.waitForState(
    state => state.version !== initial.version && !state.error,
    'version bump after dependency edit',
  );
  assert.notEqual(next.version, initial.version);

  const js2 = await dev.get('bundle.js');
  assert.equal(js2.status, 200);
  assert.match(await js2.text(), /dev_v2/);

  await dev.stop();
});

test('native vein dev serves 500 reload page on initial failure and recovers on edit', { timeout: 25_000 }, async t => {
  const dev = await startDev(t, {
    'main.ts': `import './missing.js';`,
  });

  const initial = await dev.getState();
  assert.ok(initial.error, JSON.stringify(initial));
  assert.match(String(initial.error), /missing\.js/);

  const brokenPage = await dev.get();
  assert.equal(brokenPage.status, 500);
  assert.match(brokenPage.headers.get('content-type') || '', /^text\/html/i);
  const brokenHtml = await brokenPage.text();
  assert.match(brokenHtml, /<script\b/i);
  assert.match(brokenHtml, /\/__vein/);
  assert.match(brokenHtml, /reload/i);

  await dev.edit('main.ts', `globalThis.ok = 'recovered_v2';`);
  const recovered = await dev.waitForState(
    state => state.version !== initial.version && !state.error,
    'recovery and version bump after fixing entry',
  );
  assert.notEqual(recovered.version, initial.version);

  const okPage = await dev.get();
  assert.equal(okPage.status, 200);
  assert.match(okPage.headers.get('content-type') || '', /^text\/html/i);
  const okHtml = await okPage.text();
  assert.match(okHtml, /<script\b/i);
  assert.match(okHtml, /\/__vein/);

  const js = await dev.get('bundle.js');
  assert.equal(js.status, 200);
  assert.match(await js.text(), /recovered_v2/);

  await dev.stop();
});
