import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openSse, startDevProcess } from '../scripts/dev-server.mjs';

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
  const resources = new AsyncDisposableStack();
  // Stop the watcher before it can recreate out/ during fixture removal.
  resources.defer(() => rmSync(dir, { recursive: true, force: true }));
  t.after(() => resources.disposeAsync());
  let started = false;
  let events;
  writeFiles(dir, files);
  return {
    dir,
    async startDev(entry, args = [], env = standaloneEnv) {
      assert(!started, 'Dev server already started for this fixture');
      started = true;
      const out = join(dir, 'out');
      const server = resources.use(await startDevProcess(cli,
        [entry, '--outdir', out, '--port', '0', ...args], { cwd: dir, env }));
      return {
        dir, out, ...devClient(server),
        events: () => events ??= resources.use(openSse(server.url + '__flow/events')),
        edit: (name, content) => writeFile(join(dir, name), content),
      };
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

function devClient({ url, logs }) {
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

  return { url, get, getState, waitForState };
}
