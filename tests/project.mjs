import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openSse } from '../scripts/dev-events.mjs';

export const cli = fileURLToPath(new URL('../build/flow', import.meta.url));
export const standaloneEnv = { PATH: '' };

export function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

export function makeProject(t, files, prefix = 'flow-test-', base = tmpdir()) {
  const dir = mkdtempSync(join(base, prefix));
  let server;
  let events;
  t.after(async () => {
    // Stop the watcher before it can recreate out/ during fixture removal.
    try {
      await events?.close();
    } finally {
      try {
        await server?.stop();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
  writeFiles(dir, files);
  return {
    dir,
    async startDev(entry, args = [], env = standaloneEnv) {
      assert(!server, 'Dev server already started for this fixture');
      server = launchDev(dir, entry, args, env);
      const dev = await server.ready;
      return { ...dev, events: () => events ??= openSse(dev.url + '__flow/events') };
    },
  };
}

export function runBuild(dir, entry, args = [], { expectSuccess = true, env = standaloneEnv } = {}) {
  const result = spawnSync(cli, ['build', join(dir, entry), ...args], {
    cwd: dir, env, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, result.stderr);
  if (expectSuccess) assert.equal(result.status, 0, result.stderr || result.stdout);
  else assert.notEqual(result.status, 0, 'Expected build failure');
  return result;
}

function launchDev(dir, entry, args, env) {
  const out = join(dir, 'out');
  const child = spawn(cli, ['dev', entry, '--outdir', out, '--port', '0', ...args], {
    cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const logs = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  const exited = once(child, 'exit');

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      const [code, signal] = await exited;
      assert.ok((code === 0 && signal === null) || signal === 'SIGTERM',
        `Unexpected exit code=${code} signal=${signal}\n${logs()}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for dev server\n${logs()}`)), 10_000);
    // Keep draining stdout after startup so rebuild logs never stall.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (match && Number(match[1]) > 0) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    exited.then(([code, signal]) => {
      clearTimeout(timer);
      reject(new Error(`flow dev exited early (${code}/${signal})\n${logs()}`));
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  }).then(url => {
    const get = (path = '') => fetch(url + path);
    async function getState() {
      const res = await get('__flow');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/i);
      const state = await res.json();
      assert.ok(state && typeof state === 'object' && 'version' in state && 'error' in state, JSON.stringify(state));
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
      assert.fail(`Timed out waiting for ${description}; last /__flow=${JSON.stringify(last)}\n${logs()}`);
    }

    return { dir, out, url, get, getState, waitForState, stop,
      edit: (name, content) => writeFile(join(dir, name), content) };
  });
  return { ready, stop };
}
