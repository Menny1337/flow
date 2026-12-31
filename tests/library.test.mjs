import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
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

test('module await is rejected in nested expressions, blocks and lazy factories', t => {
  const { dir } = makeProject(t, { 'main.js': `globalThis.load = () => import('./lazy');` });
  for (const code of [
    'if (true) { await work(); }',
    'for await (const entry of stream) { consume(entry); }',
    'const result = `${await work()}`;',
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
