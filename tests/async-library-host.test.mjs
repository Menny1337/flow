import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { cli, makeProject, standaloneEnv } from './project.mjs';

function build(dir, ...flags) {
  execFileSync(cli, ['build', '--entry', 'api=main.js', '--library', 'umd', ...flags],
    { cwd: dir, env: standaloneEnv, timeout: 30_000 });
}

test('CommonJS promise loaders unwrap only opt-in thenable UMD handles', async t => {
  const { dir } = makeProject(t, {
    'main.js': 'const value = await Promise.resolve(42); export function answer() { return value; }',
    'sync.js': 'export function answer() { return 43; }',
  });
  const require = createRequire(join(dir, 'host.cjs'));
  for (const [out, flag] of [['ready', '--async-library'], ['thenable', '--async-library=thenable']]) {
    build(dir, flag, '--entry', 'sync=sync.js', '--outdir', out);
    const resource = { load: name => Promise.resolve(require(`./${out}/${name}.js`)) };
    for (const [name, expected] of [['api', 42], ['sync', 43]]) {
      assert.doesNotMatch(readFileSync(join(dir, out, `${name}.js`), 'utf8'), /__veinPeer|__veinStar/);
      const handle = require(`./${out}/${name}.js`);
      const api = await resource.load(name);
      if (out === 'ready') {
        assert.equal(api, handle);
        assert.equal(api.then, undefined);
        assert.equal((await api.ready).answer(), expected);
      } else {
        assert.equal(api.answer(), expected);
        assert.equal(api, await handle.ready);
        assert.equal(api, await handle);
      }
    }
  }
});

test('a cycle reached only through a lazy chunk still links before evaluation', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export const load = () => import('./lazy.js');`,
    'lazy.js': `import { read } from './peer.js'; export const value = await Promise.resolve(42); export const answer = read();`,
    'peer.js': `import { value } from './lazy.js'; export function read() { return value; }`,
  });
  build(dir, '--async-library=thenable', '--minify', '--sourcemap');
  const api = await createRequire(join(dir, 'host.cjs'))('./dist/api.js');
  assert.equal((await api.load()).answer, 42);
});

function openResource(dir, branch, host) {
  const context = { host };
  const modules = {};
  for (const name of ['api', 'other']) {
    if (branch === 'commonjs') context.module = { exports: {} };
    if (branch === 'amd') {
      context.define = (deps, factory) => {
        assert.deepEqual([...deps], []);
        modules[name] = factory();
      };
      context.define.amd = {};
    }
    runInNewContext(readFileSync(join(dir, `dist/${name}.js`), 'utf8'), context);
    if (branch === 'commonjs') modules[name] = context.module.exports;
    if (branch === 'global') modules[name] = context[name];
  }
  const requireAmd = ([name], callback) => callback(modules[name]);
  return {
    handle: modules.api,
    load: branch === 'amd'
      ? name => new Promise(resolve => requireAmd([name], resolve))
      : name => Promise.resolve(modules[name]),
  };
}

test('UMD promise loaders and explicit readiness share lazy initialization, errors and retries', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import { service } from './service'; export function answer() { return service.answer; }`,
    'other.js': `export { service } from './service';`,
    'service.js': `export const service = await host.load();`,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    build(dir, '--entry', 'other=other.js', '--async-library=thenable', ...flags);
    for (const branch of ['commonjs', 'amd', 'global']) {
      const calls = [];
      const resource = openResource(dir, branch, {
        load() {
          const call = Promise.withResolvers();
          calls.push(call);
          return call.promise;
        },
      });
      const { handle } = resource;
      assert.equal(typeof handle.then, 'function');
      assert.equal(handle.answer, undefined);
      await setImmediate();
      assert.equal(calls.length, 0);

      const first = resource.load('api');
      const other = resource.load('other');
      await setImmediate();
      assert.equal(calls.length, 1);
      const ready = handle.ready;
      const failure = new Error('service failed');
      calls[0].reject(failure);
      await Promise.all([first, other, ready].map(p => assert.rejects(p, error => error === failure)));

      const retry = resource.load('api');
      const concurrent = resource.load('api');
      const sibling = resource.load('other');
      await setImmediate();
      assert.equal(calls.length, 2);
      assert.notEqual(handle.ready, ready);
      const service = { answer: 42 };
      calls[1].resolve(service);
      const api = await retry;
      assert.equal(api.answer(), 42);
      assert.equal(api, await concurrent);
      assert.equal(api, await handle.ready);
      assert.equal(api, await resource.load('api'));
      assert.equal((await sibling).service, service);
      assert.equal(calls.length, 2);
    }
  }
});
