import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { cli, makeProject, runBuild, standaloneEnv } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

function named(dir, args, success = true) {
  const result = spawnSync(cli, ['build', ...args], { cwd: dir, env: standaloneEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.signal, null, result.stderr);
  if (success) assert.equal(result.status, 0, result.stderr || result.stdout);
  else assert.notEqual(result.status, 0);
  return result;
}

test('merged enums and adjacent generic return arrows survive mapped UMD lowering', async t => {
  const { dir } = makeProject(t, {
    'main.ts': `
      export enum Keys {}
      export enum Keys {}
      export enum Flags { First = 40 }
      export enum Flags { Next = First + 2 }
      export const load = async (values: Promise<number>[]): Promise<number[]>=> {
        return await Promise.all(values);
      };
      export function nested() { enum Flags { First = 7 } return Flags.First; }
    `,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.ts', '--async-library=thenable', ...flags]);
    const api = await umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'commonjs');
    assert.deepEqual(Object.keys(api.Keys), []);
    assert.equal(api.Flags[42], 'Next');
    assert.equal(api.nested(), 7);
    assert.deepEqual(Array.from(await api.load([Promise.resolve(api.Flags.Next)])), [42]);
  }
});

test('quoted optional TypeScript fields retain their keys in plain and mapped async UMD', async t => {
  const source = `
    export class Values { 'optional-items'?: string[]; }
    const keys: string[] = [];
    function record(target: object, key: string) { keys.push(key); }
    class Decorated {
      @record "other-items"?: string[];
      @record 'initial-items'?: string[] = ['ok'];
      label = this['other-items'] ? 'yes' : 'no';
    }
    export const decorated = new Decorated();
    export const recorded = keys.join(',');
  `;
  const { dir } = makeProject(t, { 'main.ts': source });
  for (const flags of [[], ['--async-library', '--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.ts', '--library', 'umd', ...flags]);
    const file = join(dir, 'dist/api.js');
    const handle = umdHandle(readFileSync(file, 'utf8'), 'commonjs');
    const api = flags.length ? await handle.ready : handle;
    assert.deepEqual(Object.keys(new api.Values()), ['optional-items']);
    assert.equal(api.recorded, 'other-items,initial-items');
    assert.ok(Object.hasOwn(api.decorated, 'other-items'));
    assert.equal(api.decorated['initial-items'][0], 'ok');
    assert.equal(api.decorated.label, 'no');
    if (flags.length) {
      const map = JSON.parse(readFileSync(`${file}.map`, 'utf8'));
      assert.ok(map.sourcesContent.includes(source));
      assert.ok(decodeSourceMapV3(map).length);
    }
  }
});

test('assignment-mode instance fields run after parameter properties and before constructor statements', async t => {
  const { dir } = makeProject(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2020', useDefineForClassFields: false } }),
    'main.ts': `
      let next = 0;
      class Reader {
        index = next++
        pattern = /items/
        constructor(private source: { value: number }) {}
        answer = this.source.value;
      }
      export const answer = new Reader({ value: 42 }).answer;
      const offset = 1;
      const events: string[] = [];
      let evaluations = 0;
      function key() { evaluations++; return 'computed'; }
      function record(target: object, name: string) { events.push(name); }
      class Base {
        constructor(public start: number) { events.push('base'); }
        set total(value: number) { events.push('set:' + value); }
      }
      class Derived extends Base {
        @record 'initial-value' = this.start + this.source.value
        @record 'optional-items'?: string[];
        constructor(private source: { value: number }, offset: number) {
          if (offset) super(offset); else super(0);
          events.push('body:' + this.answer);
        }
        answer = this['initial-value'] + offset;
        @record [key()] = this.answer;
        accessor value = this.computed;
        total = this.value;
        static label = 'ok';
      }
      export const first = new Derived({ value: 39 }, 2);
      export const second = new Derived({ value: 40 }, 0);
      export const order = events.join(',');
      export const label = Derived.label;
      export const count = evaluations;
    `,
  });
  for (const flags of [[], ['--minify'], ['--async-library', '--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.ts', ...flags]);
    const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'commonjs');
    const api = flags.includes('--async-library') ? await handle.ready : handle;
    assert.equal(api.answer, 42);
    assert.equal(api.first.answer, 42);
    assert.equal(api.second.answer, 41);
    assert.equal(api.order, 'initial-value,optional-items,computed,base,set:42,body:42,base,set:41,body:41');
    assert.equal(api.count, 1);
    assert.equal(Object.hasOwn(api.first, 'optional-items'), false);
    assert.equal(Object.hasOwn(api.first, 'total'), false);
    assert.equal(api.label, 'ok');
  }
});

test('named UMD entries export to CommonJS and global names and share canonical modules', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import { state } from './shared'; export const value = state;`,
    'search.ts': `import { state } from './shared'; export function get() { return state; }`,
    'shared.ts': `export const state = { visits: 1 };`,
  });
  named(dir, ['--entry', 'main=main.ts', '--entry=search=search.ts', '--outdir', 'out',
    '--global', 'main=Host.Main', '--global', 'search=Host.Search']);
  const out = join(dir, 'out');
  assert.deepEqual(readdirSync(out).sort(), ['main.js', 'search.js']);
  assert.equal(readFileSync(join(out, 'main.js'), 'utf8').includes(dir), false);
  const context = {};
  runInNewContext(readFileSync(join(out, 'main.js'), 'utf8'), context);
  runInNewContext(readFileSync(join(out, 'search.js'), 'utf8'), context);
  assert.equal(context.Host.Main.value, context.Host.Search.get());
  assert.equal(context.Host.Main.value.visits, 1);
  const req = createRequire(join(out, 'fixture.cjs'));
  assert.equal(req('./main.js').value, req('./search.js').get());
  assert.equal(req('./main.js').value.visits, 1);
});

test('single library entry infers its output name and supports CJS and global modes', t => {
  const { dir } = makeProject(t, {
    'search/index.ts': `export const answer = 42; export default 'ok';`,
  });
  runBuild(dir, 'search/index.ts', ['--outdir', 'umd', '--library']);
  assert.ok(existsSync(join(dir, 'umd', 'search.js')));
  assert.equal(existsSync(join(dir, 'umd', 'index.html')), false);
  const req = createRequire(join(dir, 'umd', 'fixture.cjs'));
  assert.deepEqual({ ...req('./search.js') }, { answer: 42, default: 'ok' });
  runBuild(dir, 'search/index.ts', ['--outdir', 'cjs', '--library=cjs']);
  assert.equal(existsSync(join(dir, 'cjs', 'search.js')), true);
  const context = {};
  runBuild(dir, 'search/index.ts', ['--outdir', 'global', '--library', 'global', '--global-name', 'Example.Search']);
  runInNewContext(readFileSync(join(dir, 'global', 'search.js'), 'utf8'), context);
  assert.equal(context.Example.Search.answer, 42);
});

test('synchronous app and library outputs diagnose top-level await before emitting code', t => {
  const { dir } = makeProject(t, {
    'main.js': `const value = await Promise.resolve(42); globalThis.result = value;`,
    'host.js': `import { value } from './resource'; export const answer = value + 1;`,
    'resource.js': `export const value = await Promise.resolve(41);`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    for (const format of ['', 'umd', 'cjs', 'global']) {
      const args = format ? ['--entry', 'api=host.js', '--library', format] : ['main.js'];
      const { stderr } = named(dir, [...args, ...flags], false);
      assert.match(stderr, format ? /resource\.js/ : /main\.js/);
      assert.match(stderr, /top-level await.*synchronous.*async function/i);
      if (!format) assert.match(stderr, /at byte 14\b/);
      assert.ok(!existsSync(join(dir, 'dist', format ? 'api.js' : 'bundle.js')));
    }
  }
});

test('CommonJS await bindings stay synchronous in plain and readiness factories', async t => {
  const { dir } = makeProject(t, {
    'main.js': `const data = require('./data'); const methods = require('./methods');
      module.exports = [data.v, methods.m(6), data.text];`,
    'data.js': 'var await = 5; module.exports = { v: await + 1, text: `${await + 2}` };',
    'methods.js': `module.exports = { m(await) { return await + 1; } };`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    for (const async of [false, true]) {
      named(dir, ['--entry', 'api=main.js', '--library', 'umd', ...(async ? ['--async-library'] : []), ...flags]);
      const api = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'commonjs');
      assert.deepEqual(Array.from(async ? await api.ready : api), [6, 7, '7']);
    }
  }
});

test('an await parameter does not hide a top-level await in a later interpolation', async t => {
  const { dir } = makeProject(t, {
    'main.js': 'const obj = { m(await) { return await + 1; } }; module.exports = `${await host.load()}`;',
  });
  const args = ['--entry', 'api=main.js', '--minify', '--sourcemap'];
  assert.match(named(dir, args, false).stderr, /Unsupported top-level await/);
  named(dir, [...args, '--async-library']);
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', { load: async () => 42 });
  assert.equal(await handle.ready, '42');
});

test('module await is rejected in nested expressions, blocks and lazy factories', t => {
  const { dir } = makeProject(t, { 'main.js': `globalThis.load = () => import('./lazy');` });
  for (const code of [
    'if (true) { await work(); }',
    'for await (const entry of stream) { consume(entry); }',
    'const result = `${await work()}`;',
    'const { [await work()]: result } = values;',
    'const data = { value: (await work()) };',
    'const op = ok ? async () => await work() : await fallback();',
    'const f = async () => 1\nawait work();',
    'async function f() {}\nawait(Promise.resolve(1))\n{}',
    'let as = Promise.resolve(1); const value = await as;',
    'const obj = {async [await work()]() {}};',
  ]) {
    writeFileSync(join(dir, 'lazy.js'), code);
    const { stderr } = runBuild(dir, 'main.js', ['--minify', '--sourcemap'], { expectSuccess: false });
    assert.match(stderr, /lazy\.js: .*top-level await/i, code);
  }
});

test('named UMD exports synchronous values and async functions without awaiting the factory', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import { value } from './resource';
      export const sync = value;
      const helpers = { await: async x => await Promise.resolve(x), async read() { return await this.await(value); } };
      const text = 'await'; // await ignored()
      class Host { await()
        { return helpers.read(); } async load() { return await this.await(); } }
      export async function load() { return 1 + await new Host().load(); }
      export const label = async () => \`\${await helpers.await(text)}\`;
      export const choose = async yes => yes ? await load() : await helpers.read();`,
    'resource.js': 'export const value = 41;',
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--library', 'umd', '--global', 'api=Host.Api', ...flags]);
    const ctx = {};
    runInNewContext(readFileSync(join(dir, 'dist/api.js'), 'utf8'), ctx);
    const api = ctx.Host.Api;
    assert.equal(api.sync, 41);
    assert.equal(await api.load(), 42);
    assert.equal(await api.label(), 'await');
    assert.equal(await api.choose(false), 41);
  }
});

function umdHandle(code, branch, host, context = {}) {
  context.host = host;
  let amd;
  if (branch === 'commonjs') context.module = { exports: {} };
  if (branch === 'amd') {
    context.define = (deps, factory) => {
      assert.deepEqual([...deps], []);
      amd = factory(); // AMD stores the factory result without awaiting it.
    };
    context.define.amd = {};
  }
  runInNewContext(code, context);
  if (branch === 'global') return context.api;
  assert.equal(context.api, undefined);
  return branch === 'amd' ? amd : context.module.exports;
}

test('async UMD hosts explicitly await one lazy, retryable initialization', async t => {
  const { dir } = makeProject(t, {
    'package.json': '{"name":"generic-await-repro","private":true,"type":"module","sideEffects":false}',
    'service.js': `export const service = await globalThis.host.load('example-service');`,
    'main.js': `import { service } from './service.js';\n\nexport function answer() {\n  return service.answer;\n}`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--library', 'umd', '--async-library', ...flags]);
    const file = join(dir, 'dist/api.js');
    const code = readFileSync(file, 'utf8');
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(`${file}.map`, 'utf8'));
      const mappings = decodeSourceMapV3(map);
      const lines = code.split('\n');
      for (const [source, origLine, origCol, token] of [
        ['service.js', 0, 23, 'await globalThis.host.load'],
        ['service.js', 0, 45, "load('example-service')"],
        ['main.js', 3, 17, 'answer'],
      ]) {
        assert.ok(mappings.some(m => map.sources[m.srcIdx].endsWith(source) &&
          m.origLine === origLine && m.origCol === origCol && lines[m.genLine].startsWith(token, m.genCol)), token);
      }
    }
    for (const branch of ['global', 'commonjs', 'amd']) {
      const calls = [];
      const handle = umdHandle(code, branch, {
        load(name) {
          assert.equal(name, 'example-service');
          const call = Promise.withResolvers();
          calls.push(call);
          return call.promise;
        },
      });
      assert.equal(handle.then, undefined);
      await setImmediate();
      assert.equal(calls.length, 0);
      const first = handle.ready;
      assert.equal(handle.ready, first);
      await setImmediate();
      assert.equal(calls.length, 1);
      assert.equal(handle.answer, undefined);
      const failure = new Error('service failed');
      calls[0].reject(failure);
      // No unhandled rejection even if the host observes the failure on a later turn.
      await setImmediate();
      await assert.rejects(first, error => error === failure);
      assert.equal(calls.length, 1);
      const retry = handle.ready;
      assert.notEqual(retry, first);
      assert.equal(handle.ready, retry);
      let exposed = false;
      const loaded = retry.then(api => { exposed = true; return api; });
      await setImmediate();
      assert.equal(calls.length, 2);
      assert.equal(exposed, false);
      calls[1].resolve({ answer: 42 });
      const api = await loaded;
      assert.equal(api.answer(), 42);
      assert.equal(handle.ready, retry);
      assert.equal(await handle.ready, api);
      assert.equal(calls.length, 2);
    }
  }
});

test('a ready attempt shares synchronous failures through direct and nested dependencies', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './once'; import './a'; import './b'; import './c'; export const value = 42;`,
    'once.js': `host.events.push('once');`,
    'a.js': `import './left'; await 0; host.events.push('a');`,
    'b.js': `import './right'; await 0; host.events.push('b');`,
    'c.js': `import './shared'; await 0; host.events.push('c');`,
    'left.js': `module.exports = require('./shared');`,
    'right.js': `import './middle';`,
    'middle.js': `import './shared';`,
    'shared.js': `host.events.push('shared'); if (++host.runs === 1) throw host.failure;`,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
    const code = readFileSync(join(dir, 'dist/api.js'), 'utf8');
    for (const failure of [new Error('once'), undefined]) {
      const host = { events: [], runs: 0, failure };
      const handle = umdHandle(code, 'global', host);
      const first = handle.ready;
      assert.equal(handle.ready, first);
      await setImmediate();
      await assert.rejects(first, error => error === failure);
      assert.deepEqual(host.events, ['once', 'shared']);
      assert.equal((await handle.ready).value, 42);
      assert.deepEqual(host.events, ['once', 'shared', 'shared', 'a', 'b', 'c']);
    }
  }
});

test('a suspended sibling cannot retry a sync failure after the host sees the rejection', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './left'; import './right';`,
    'left.js': `import './leaf'; await 0;`,
    'right.js': `await host.gate; require('./leaf'); host.completed++;`,
    'leaf.js': `if (++host.runs === 1) throw host.error;`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const gate = Promise.withResolvers();
  const host = { gate: gate.promise, runs: 0, completed: 0, error: new Error('failed') };
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', host);
  await assert.rejects(handle.ready, error => error === host.error);
  gate.resolve();
  await setImmediate();
  assert.equal(host.runs, 1);
  assert.equal(host.completed, 0);
  await handle.ready;
  assert.equal(host.runs, 2);
  assert.equal(host.completed, 1);
});

test('async UMD orders static dependencies and shares only completed exports and in-flight work across entries', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './before'; import { service } from './chain'; import './after';
      host.events.push('main'); export const value = service; export function read() { return require('./late').get(); }`,
    'second.js': `export * from './chain';`,
    'chain.js': `import { service } from './service'; host.events.push('chain'); export { service };`,
    'service.js': `host.events.push('load'); export const service = await host.load();`,
    'before.js': `host.events.push('before');`,
    'after.js': `host.events.push('after'); host.resume();`,
    'late.js': `host.events.push('late'); exports.get = async () => await Promise.resolve(42);`,
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--entry', 'other=second.js', '--async-library', ...flags]);
    const events = [];
    const gate = Promise.withResolvers();
    const ctx = { host: { events, load: () => gate.promise, resume: () => gate.resolve({ answer: 42 }) } };
    for (const name of ['api', 'other']) runInNewContext(readFileSync(join(dir, `dist/${name}.js`), 'utf8'), ctx);
    const [api, other] = await Promise.all([ctx.api.ready, ctx.other.ready]);
    assert.equal(api.value.answer, 42);
    assert.equal(api.value, other.service);
    assert.deepEqual(events, ['before', 'load', 'after', 'chain', 'main']);
    assert.equal(await api.read(), 42);
    assert.equal(events.at(-1), 'late');
  }
});

test('async UMD retries immediately through short and long paths to the same failed module', async t => {
  const files = {
    'main.js': `import './service'; export { value } from './layer9';`,
    'service.js': `export const value = await host.load();`,
  };
  for (let i = 0; i < 10; i++) files[`layer${i}.js`] = `export { value } from './${i ? `layer${i - 1}` : 'service'}';`;
  const { dir } = makeProject(t, files);
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const failure = new Error('try again');
  let attempts = 0;
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', {
    async load() {
      if (++attempts === 1) throw failure;
      return 42;
    },
  });
  await assert.rejects(handle.ready, error => error === failure);
  assert.equal((await handle.ready).value, 42);
  assert.equal(attempts, 2);
});

test('a failed async entry retries its body without repeating successful dependencies', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import { token } from './service'; export const result = await host.init(token);`,
    'service.js': `export const token = await host.load();`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify', '--sourcemap']);
  const failure = new Error('entry failed');
  let loads = 0;
  const seen = [];
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'commonjs', {
    async load() { loads++; return {}; },
    init(token) {
      seen.push(token);
      if (seen.length === 1) throw failure;
      return 42;
    },
  });
  await assert.rejects(handle.ready, error => error === failure);
  assert.equal((await handle.ready).result, 42);
  assert.equal(loads, 1);
  assert.equal(seen[0], seen[1]);
});

test('CommonJS gets a readiness handle even for synchronous entries only when requested', async t => {
  const { dir } = makeProject(t, {
    'main.js': `const helper = require('./helper'); export function answer() { return helper.value; }`,
    'helper.js': `exports.value = 42; exports.read = async () => await Promise.resolve(42);`,
  });
  const req = createRequire(join(dir, 'host.cjs'));
  named(dir, ['--entry', 'api=main.js', '--async-library', '--outdir', 'async']);
  const handle = req('./async/api.js');
  assert.equal(handle.answer, undefined);
  const api = await handle.ready;
  assert.equal(api.answer(), 42);
  named(dir, ['--entry', 'api=main.js', '--outdir', 'sync']);
  const sync = req('./sync/api.js');
  assert.equal(sync.ready, undefined);
  assert.equal(sync, api);
});

test('a synchronous cycle waits for an external service and retries without exposing partial exports', async t => {
  const { dir } = makeProject(t, {
    'package.json': '{"sideEffects":false}',
    'main.js': `import { left } from './left'; export function answer() { return left(); }`,
    'left.js': `import { right } from './right'; import { service } from './service';
      host.events.push('left'); export function left() { return right() + service.value; }`,
    'right.js': `import { left } from './left'; host.events.push('right');
      export function right() { return 40; } export function viaLeft() { return left(); }`,
    'service.js': `export const service = await globalThis.host.load('service');`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--library', 'umd', '--async-library', ...flags]);
    const code = readFileSync(join(dir, 'dist/api.js'), 'utf8');
    for (const branch of ['global', 'amd', 'commonjs']) {
      const calls = [];
      const events = [];
      const handle = umdHandle(code, branch, { events, load(name) {
        assert.equal(name, 'service');
        const gate = Promise.withResolvers();
        calls.push(gate);
        return gate.promise;
      } });
      assert.equal(calls.length, 0);
      const first = handle.ready;
      assert.equal(first, handle.ready);
      await setImmediate();
      assert.deepEqual(events, []);
      assert.equal(handle.answer, undefined);
      const error = new Error('offline');
      calls[0].reject(error);
      await assert.rejects(first, e => e === error);
      assert.deepEqual(events, []);
      const retry = handle.ready;
      await setImmediate();
      assert.equal(calls.length, 2);
      const service = { value: 2 };
      calls[1].resolve(service);
      const api = await retry;
      assert.equal(api.answer(), 42);
      service.value++;
      assert.equal((await handle.ready).answer(), 43);
      assert.deepEqual(events, ['right', 'left']);
    }
  }
});

test('entries share a cycle and discard all its captured bindings after a failed body', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export { token } from './left';`,
    'other.js': `export { read } from './right';`,
    'left.js': `import './right'; import './service'; export const token = {};
      if (++host.left === 1) throw host.error;`,
    'right.js': `import { token } from './left'; host.right++; export function read() { return token; }`,
    'service.js': `host.loads++; await host.gate;`,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--entry', 'other=other.js', '--async-library', ...flags]);
    const gate = Promise.withResolvers();
    const host = { left: 0, right: 0, loads: 0, error: new Error('retry'), gate: gate.promise };
    const ctx = { host };
    for (const name of ['api', 'other']) runInNewContext(readFileSync(join(dir, `dist/${name}.js`), 'utf8'), ctx);
    const first = [ctx.api.ready, ctx.other.ready];
    await setImmediate();
    assert.deepEqual([host.loads, host.left, host.right], [1, 0, 0]);
    gate.resolve();
    for (const job of first) await assert.rejects(job, e => e === host.error);
    assert.deepEqual([host.loads, host.left, host.right], [1, 1, 1]);
    const [other, api] = await Promise.all([ctx.other.ready, ctx.api.ready]);
    assert.equal(other.read(), api.token);
    assert.deepEqual([host.loads, host.left, host.right], [1, 2, 2]);
  }
});

test('cycles start external siblings in import order and preserve startup binding errors', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './left';`,
    'left.js': `import './before'; import './right'; import './resume'; export const value = 42;`,
    'right.js': `import { value } from './left'; import './service'; host.read(value);`,
    'service.js': `host.events.push('load'); await host.gate;`,
    'before.js': `host.events.push('before');`,
    'resume.js': `host.events.push('resume'); host.resume();`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify', '--sourcemap']);
  const gate = Promise.withResolvers();
  const host = { events: [], gate: gate.promise, resume: gate.resolve, read: assert.fail };
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', host);
  const ready = handle.ready;
  await setImmediate();
  assert.deepEqual(host.events, ['before', 'load', 'resume']);
  await assert.rejects(ready, { name: 'ReferenceError' });
});

test('top-level await inside a cycle shares readiness and retries with fresh live bindings', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export { answer } from './left';`,
    'other.js': `export { readService } from './right';`,
    'left.js': `import { right } from './right'; export const service = await globalThis.host.load('service');
      export function answer() { return right() + service.value; }`,
    'right.js': `import { service } from './left'; host.runs++;
      export function right() { return 40; } export function readService() { return service.value; }`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--entry', 'other=other.js', '--async-library', ...flags]);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(dir, 'dist/api.js.map'), 'utf8'));
      const lines = readFileSync(join(dir, 'dist/api.js'), 'utf8').split('\n');
      const token = 'await globalThis.host.load';
      assert.ok(decodeSourceMapV3(map).some(m => map.sources[m.srcIdx].endsWith('/left.js') &&
        map.sourcesContent[m.srcIdx].split('\n')[m.origLine].startsWith(token, m.origCol) &&
        lines[m.genLine].startsWith(token, m.genCol)));
    }
    const calls = [];
    const ctx = { host: { runs: 0, load(name) {
      assert.equal(name, 'service');
      const gate = Promise.withResolvers();
      calls.push(gate);
      return gate.promise;
    } } };
    for (const name of ['api', 'other']) runInNewContext(readFileSync(join(dir, `dist/${name}.js`), 'utf8'), ctx);
    const first = [ctx.api.ready, ctx.other.ready];
    assert.equal(first[0], ctx.api.ready);
    await setImmediate();
    assert.deepEqual([ctx.host.runs, calls.length], [1, 1]);
    const failure = new Error('offline');
    calls[0].reject(failure);
    for (const job of first) await assert.rejects(job, error => error === failure);
    const retry = Promise.all([ctx.api.ready, ctx.other.ready]);
    await setImmediate();
    assert.deepEqual([ctx.host.runs, calls.length], [2, 2]);
    const service = { value: 2 };
    calls[1].resolve(service);
    const [api, other] = await retry;
    assert.equal(api.answer(), 42);
    assert.equal(other.readService(), 2);
    service.value++;
    assert.equal((await ctx.api.ready).answer(), 43);
    assert.equal((await ctx.other.ready).readService(), 3);
  }
});

test('cycle back edges expose hoisted functions but retain the TDZ for eager reads', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './right'; export function early() { return 40; }
      export const service = await host.load();`,
  });
  for (const pause of ['', 'await 0;']) {
    writeFileSync(join(dir, 'right.js'), `import { early, service } from './main';
      host.seen.push(early()); ${pause} export const value = service;`);
    for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
      named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
      const host = { seen: [], load: assert.fail };
      const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', host);
      await assert.rejects(handle.ready, { name: 'ReferenceError' });
      await assert.rejects(handle.ready, { name: 'ReferenceError' });
      assert.deepEqual(host.seen, [40, 40]);
    }
  }
});

test('a star barrel exposes the TDZ of an async sibling before its first visit', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export * from './right'; export * from './left';`,
    'right.js': `import { service } from './main'; export const snapshot = service;`,
    'left.js': `import './main'; export const service = await host.load();`,
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
    const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', { load: assert.fail });
    await assert.rejects(handle.ready, { name: 'ReferenceError' });
  }
});

test('an external star export reaches cycle peers before their bodies run', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export * from './barrel'; export * from './read'; await 0;`,
    'barrel.js': `export * from './external'; import './main';`,
    'read.js': `import { value } from './main'; export const snapshot = value;`,
    'external.js': `export const value = 42;`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global');
  assert.equal((await handle.ready).snapshot, 42);
});

test('async barrel cycles start siblings before waiting and join previously visited dependencies', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export * from './barrel';`,
    'barrel.js': `export * from './left'; export * from './right';`,
    'left.js': `import { value } from './right'; import './resume'; import './observer';
      export function early() { return 40; }
      host.events.push('left'); export const answer = value + await host.load();`,
    'right.js': `import { early } from './main'; host.events.push('right');
      export const value = early() + await host.gate; host.events.push('done');`,
    'resume.js': `import './barrel'; host.events.push('resume'); host.resume(1);`,
    'observer.js': `import { value } from './right'; host.events.push(value);`,
  });
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
    const gate = Promise.withResolvers();
    const host = { events: [], gate: gate.promise, resume: gate.resolve, load: async () => 1 };
    const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'amd', host);
    const api = await handle.ready;
    assert.equal(api.answer, 42);
    assert.equal(api.value, 41);
    assert.deepEqual(host.events, ['right', 'resume', 'done', 41, 'left']);
  }
});

test('a self import sees the initialized export without awaiting itself', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import * as self from './main'; export const value = await host.load();
      export const answer = self.value + 2;`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'commonjs', { load: async () => 40 });
  assert.equal((await handle.ready).answer, 42);
});

test('an immediate retry skips a failed service still unwinding through a cycle dependency', async t => {
  const files = {
    'main.js': `import './service'; export * from './left';`,
    'left.js': `import './right'; export const answer = await 42;`,
    'right.js': `import './left'; import './layer9';`,
    'service.js': `await host.load();`,
  };
  for (let i = 0; i < 10; i++) files[`layer${i}.js`] = `import './${i ? `layer${i - 1}` : 'service'}';`;
  const { dir } = makeProject(t, files);
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const error = new Error('offline');
  let attempts = 0;
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', {
    async load() { if (++attempts === 1) throw error; },
  });
  await assert.rejects(handle.ready, reason => reason === error);
  assert.equal((await handle.ready).answer, 42);
  assert.equal(attempts, 2);
});

test('concurrent cyclic and acyclic entries see the same immediate service failure', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './right'; import './service'; await 0;`,
    'right.js': `import './main';`,
    'other.js': `import './service';`,
    'service.js': `await host.load();`,
  });
  named(dir, ['--entry', 'api=main.js', '--entry', 'other=other.js', '--async-library', '--minify']);
  for (const names of [['api', 'other'], ['other', 'api']]) {
    const failure = new Error('offline');
    let calls = 0;
    const ctx = { host: { load() { if (++calls === 1) throw failure; } } };
    for (const name of names) runInNewContext(readFileSync(join(dir, `dist/${name}.js`), 'utf8'), ctx);
    const jobs = names.map(name => ctx[name].ready);
    for (const job of jobs) await assert.rejects(job, error => error === failure);
    assert.equal(calls, 1);
    await Promise.all(names.map(name => ctx[name].ready));
    assert.equal(calls, 2);
  }
});

test('async UMD rejects synchronous access to async modules at its source', t => {
  const { dir } = makeProject(t, {
    'service.js': `export const service = await host.load();`,
    'chain.js': `export * from './service';`,
    'cycle.js': `import './main'; export * from './chain';`,
  });
  for (const [code, error] of [
    [`module.exports = require('./chain');`, /main\.js: .*synchronous require.*chain\.js at byte 25/],
    [`import './service'; export const get = () => require('./service');`, /main\.js: .*synchronous require.*service\.js at byte/],
    [`export const get = name => require(\`./\${name}.js\`);`, /main\.js: .*synchronous require.*at byte/],
    [`import './cycle'; require('./main');`, /main\.js: .*synchronous require.*main\.js at byte/],
    [`import './cycle'; await host.load(); require('./cycle');`, /main\.js: .*synchronous require.*cycle\.js at byte/],
  ]) {
    writeFileSync(join(dir, 'main.js'), code);
    for (const flags of [[], ['--minify', '--sourcemap']]) {
      const result = named(dir, ['--entry', 'api=main.js', '--async-library', ...flags], false);
      assert.match(result.stderr, error);
      assert.ok(!existsSync(join(dir, 'dist/api.js')));
    }
  }
});

test('async UMD validates cached dependencies before emitting any minified entry', t => {
  const { dir } = makeProject(t, {
    'main.js': `export { value } from './chain';`,
    'chain.js': `export * from './service';`,
    'service.js': `export const value = await host.load();`,
    'other.js': `module.exports = require('./chain');`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    const result = named(dir, ['--entry', 'api=main.js', '--entry', 'other=other.js',
      '--async-library', '--minify', ...flags], false);
    assert.match(result.stderr, /other\.js: .*synchronous require.*chain\.js at byte/);
    assert.ok(!existsSync(join(dir, 'dist/api.js')));
  }
});

test('UMD readiness does not fetch lazy chunks and imports wait for their own service', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import { left } from './left'; export function answer() { return left(); }
      export function load() { return import('./lazy'); } export function next() { return 43; }`,
    'left.js': `import { right } from './right'; import { service } from './service';
      export function left() { return right() + service.value; }`,
    'right.js': `import { left } from './left'; export function right() { return 40; }
      export function read() { return left(); }`,
    'service.js': `export const service = await host.start();`,
    'lazy.js': `import { answer } from './main'; import { value } from './delay';
      export const lazy = await host.finish(value, answer());`,
    'delay.js': `export const value = await host.delay();`,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
    const read = file => readFileSync(join(dir, 'dist', file), 'utf8');
    if (flags.includes('--sourcemap')) {
      for (const [file, source, token, generated] of [
        ['api.js', 'main.js', "import('./lazy')", 'require.__veinImport'],
        ['api.js', 'main.js', '43', '43'],
        ['chunk-api-lazy.js', 'lazy.js', 'await host.finish', 'await host.finish'],
        ['chunk-api-lazy.js', 'delay.js', 'await host.delay', 'await host.delay'],
      ]) {
        const map = JSON.parse(read(`${file}.map`));
        const lines = read(file).split('\n');
        assert.ok(decodeSourceMapV3(map).some(m => map.sources[m.srcIdx].endsWith(`/${source}`) &&
          map.sourcesContent[m.srcIdx].split('\n')[m.origLine].startsWith(token, m.origCol) &&
          lines[m.genLine].startsWith(generated, m.genCol)), token);
      }
    }
    for (const branch of ['global', 'amd', 'commonjs']) {
      const gate = Promise.withResolvers();
      const events = [];
      const ctx = { __veinLoadChunk(file) { events.push('download'); runInNewContext(read(file), ctx); } };
      const handle = umdHandle(read('api.js'), branch, {
        start() { events.push('start'); return { value: 2 }; },
        delay() { events.push('delay'); return gate.promise; },
        finish(value, answer) { events.push(answer); return value; },
      }, ctx);
      assert.deepEqual(events, []);
      const api = await handle.ready;
      assert.equal(api.answer(), 42);
      assert.deepEqual(events, ['start']);
      const a = api.load();
      const b = api.load();
      await setImmediate();
      assert.deepEqual(events, ['start', 'download', 'delay']);
      gate.resolve('LAZY');
      const loaded = await a;
      assert.equal(loaded.lazy, 'LAZY');
      assert.equal(await b, loaded);
      assert.equal(await api.load(), loaded);
      assert.deepEqual(events, ['start', 'download', 'delay', 42]);
    }
  }
});

test('lazy downloads and failed module bodies retry separately without repeating completed work', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export function load() { return import('./lazy'); }`,
    'lazy.js': `import { token } from './dep'; export const value = await host.init(token);`,
    'dep.js': `export const token = await host.token();`,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    named(dir, ['--entry', 'api=main.js', '--async-library', ...flags]);
    const read = file => readFileSync(join(dir, 'dist', file), 'utf8');
    const network = new Error('network');
    const failure = new Error('initialization');
    const token = {};
    let requests = 0, deps = 0, runs = 0;
    const ctx = { __veinLoadChunk(file) {
      if (++requests === 1) throw network;
      if (requests === 2) return;
      runInNewContext(read(file), ctx);
    } };
    const handle = umdHandle(read('api.js'), 'global', {
      token() { deps++; return token; },
      async init(value) { assert.equal(value, token); if (++runs === 1) throw failure; return 42; },
    }, ctx);
    const api = await handle.ready;
    for (const error of [e => e === network, /Chunk did not register/, e => e === failure]) {
      const a = api.load(), b = api.load();
      await assert.rejects(a, error);
      await assert.rejects(b, error);
      assert.equal(await handle.ready, api);
    }
    assert.equal((await api.load()).value, 42);
    assert.deepEqual([requests, deps, runs], [3, 1, 2]);
  }
});

test('a retry cannot replace the failure seen by a suspended sibling from an earlier attempt', async t => {
  const { dir } = makeProject(t, {
    'main.js': `import './left'; import './right'; export const load = () => import('./lazy');`,
    'left.js': `import './leaf'; await 0;`,
    'right.js': `await host.gate; try { require('./leaf'); } catch (error) { host.seen.push(error); throw error; }`,
    'leaf.js': `if (++host.runs <= 2) throw host.errors[host.runs - 1];`,
    'lazy.js': `export const value = 42;`,
  });
  named(dir, ['--entry', 'api=main.js', '--async-library', '--minify']);
  const gate = Promise.withResolvers();
  const host = { gate: gate.promise, runs: 0, errors: [new Error('first'), new Error('second')], seen: [] };
  const handle = umdHandle(readFileSync(join(dir, 'dist/api.js'), 'utf8'), 'global', host);
  for (const error of host.errors) await assert.rejects(handle.ready, e => e === error);
  gate.resolve();
  await setImmediate();
  assert.deepEqual(host.seen, [host.errors[0]]);
  assert.equal(host.runs, 2);
  await handle.ready;
  assert.equal(host.runs, 3);
});

test('async UMD reports direct circular waits and unsupported async worker startup', t => {
  const { dir } = makeProject(t, {
    'main.js': `export const value = await import('./lazy');`,
  });
  for (const body of [`import './main';`, `await import('./main');`]) {
    writeFileSync(join(dir, 'lazy.js'), body);
    const result = named(dir, ['--entry', 'api=main.js', '--async-library', '--minify'], false);
    assert.match(result.stderr, /main\.js: Circular wait at byte 21: awaited import\(\).*lazy\.js/);
  }
  writeFileSync(join(dir, 'main.js'), `import './lazy'; await import('./lazy');`);
  writeFileSync(join(dir, 'lazy.js'), `export * from './main';`);
  const cycle = named(dir, ['--entry', 'api=main.js', '--async-library'], false);
  assert.match(cycle.stderr, /main\.js: Circular wait at byte 17: awaited import\(\).*lazy\.js/);
  writeFileSync(join(dir, 'main.js'), `export const load = () => import('./lazy');`);
  writeFileSync(join(dir, 'lazy.js'), `export const url = import.meta.url; await host.start();`);
  const worker = named(dir, ['--entry', 'api=main.js', '--async-library', '--minify'], false);
  assert.match(worker.stderr, /lazy\.js: Unsupported async worker startup/);
  writeFileSync(join(dir, 'main.js'), `import url from './lazy.js?worker&url'; export { url };`);
  const standalone = named(dir, ['--entry', 'api=main.js', '--async-library'], false);
  assert.match(standalone.stderr, /Worker startup .*lazy\.js.*top-level await/);
});

test('two CommonJS hosts share a lazy async module across chunked readiness handles', async t => {
  const { dir } = makeProject(t, {
    'main.js': `export function load() { return import('./lazy'); }`,
    'second.js': `export const token = (await import('./lazy')).token;`,
    'lazy.js': `export const token = await Promise.resolve({});`,
  });
  named(dir, ['--entry', 'api=main.js', '--entry', 'second=second.js', '--async-library', '--minify', '--sourcemap']);
  const req = createRequire(join(dir, 'host.cjs'));
  const api = await req('./dist/api.js').ready;
  const [lazy, second] = await Promise.all([api.load(), req('./dist/second.js').ready]);
  assert.equal(lazy.token, second.token);
});

test('named lazy chunks and shared modules coexist across independently loaded entries', async t => {
  const { dir } = makeProject(t, {
    'main.ts': `export function load() { return import('./lazy'); }`,
    'search.ts': `export function load() { return import('./lazy'); }`,
    'lazy.ts': `export const token = {};`,
  });
  named(dir, ['--entry', 'main=main.ts', '--entry', 'search=search.ts', '--library=cjs',
    '--outdir', 'out', '--minify']);
  const out = join(dir, 'out');
  assert.ok(existsSync(join(out, 'chunk-main-lazy.js')));
  assert.ok(existsSync(join(out, 'chunk-search-lazy.js')));
  const req = createRequire(join(out, 'fixture.cjs'));
  const a = await req('./main.js').load();
  const b = await req('./search.js').load();
  assert.equal(a.token, b.token);
});

test('named builds resolve shared rooted globs against each entry package', t => {
  const { dir } = makeProject(t, {
    'main/package.json': '{}',
    'main/index.js': `export { pages } from '../shared';`,
    'main/pages/home.js': `export default 'home';`,
    'search/package.json': '{}',
    'search/index.js': `export { pages } from '../shared';`,
    'search/pages/results.js': `export default 'results';`,
    'shared.js': `export const pages = import.meta.glob('/pages/*.js');`,
  });
  for (const flags of [[], ['--sourcemap']]) {
    named(dir, ['--entry', 'main=main/index.js', '--entry', 'search=search/index.js',
      '--library=umd', '--minify', ...flags]);
    for (const [name, page] of [['main', 'home'], ['search', 'results']]) {
      const context = {};
      runInNewContext(readFileSync(join(dir, 'dist', `${name}.js`), 'utf8'), context);
      assert.deepEqual(Object.keys(context[name].pages), [`/pages/${page}.js`]);
    }
  }
});

test('named libraries preserve source maps and emit distinct styles and assets', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import './main.css'; import icon from './a/icon.svg'; export const value = 42; export { icon };`,
    'search.ts': `import './search.css'; import icon from './b/icon.svg'; export const value = 7; export { icon };`,
    'main.css': '.main { color: red }',
    'search.css': '.search { color: blue }',
    'a/icon.svg': '<svg>main</svg>',
    'b/icon.svg': '<svg>search</svg>',
  });
  named(dir, ['--entry', 'main=main.ts', '--entry', 'search=search.ts', '--outdir', 'out',
    '--sourcemap', '--minify']);
  const out = join(dir, 'out');
  assert.match(readFileSync(join(out, 'main.css'), 'utf8'), /red/);
  assert.match(readFileSync(join(out, 'search.css'), 'utf8'), /blue/);
  const map = JSON.parse(readFileSync(join(out, 'main.js.map'), 'utf8'));
  assert.ok(map.sources.some(path => path.endsWith('/main.ts') || path === 'main.ts'));
  assert.ok(decodeSourceMapV3(map).length);
  assert.match(readFileSync(join(out, 'main.js'), 'utf8'), /sourceMappingURL=main\.js\.map/);
  const assets = readdirSync(join(out, 'assets'));
  assert.deepEqual(assets.sort(), ['main-0-icon.svg', 'search-0-icon.svg']);
});

test('named hashes use stable logical names and clean only that entry’s stale outputs', t => {
  const { dir } = makeProject(t, {
    'main.ts': `export const value = 1;`,
    'search.ts': `export const value = 2;`,
  });
  const args = ['--entry', 'main=main.ts', '--entry', 'search=search.ts', '--outdir', 'out', '--hash'];
  named(dir, args);
  const out = join(dir, 'out');
  const first = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.match(first['main.js'], /^main\.[0-9a-f]{8}\.js$/);
  assert.match(first['search.js'], /^search\.[0-9a-f]{8}\.js$/);
  writeFileSync(join(dir, 'main.ts'), `export const value = 3;`);
  named(dir, args);
  const second = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.notEqual(second['main.js'], first['main.js']);
  assert.equal(second['search.js'], first['search.js']);
  assert.equal(existsSync(join(out, first['main.js'])), false);
  assert.equal(existsSync(join(out, first['search.js'])), true);
});

test('named entry validation rejects duplicates and unknown global names', t => {
  const { dir } = makeProject(t, { 'main.ts': 'export const x = 1;' });
  assert.match(named(dir, ['--entry', 'main=main.ts', '--entry', 'MAIN=main.ts'], false).stderr, /Duplicate/);
  assert.match(named(dir, ['--entry', 'main=main.ts', '--global', 'missing=Host'], false).stderr, /Unknown/);
  assert.match(named(dir, ['--entry', 'main=main.ts', '--global', 'main=bad-name'], false).stderr, /Invalid/);
  assert.match(named(dir, ['--entry', 'main=main.ts', '--library', 'invalid'], false).stderr, /Invalid/);
});
