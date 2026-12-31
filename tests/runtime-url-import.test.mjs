import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { constants, createContext, runInContext, runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const fixture = readFileSync(new URL('./fixtures/runtime-url-import.js', import.meta.url), 'utf8');
const native = { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER };

function runWithChunks(out, code) {
  const context = { URL };
  const vm = createContext(context);
  context.__veinLoadChunk = file => {
    runInContext(readFileSync(join(out, file), 'utf8'), vm, native);
  };
  runInContext(code, vm, native);
  return context;
}

test('the public runtime URL fixture stays native and rejects at runtime in minified mapped builds', async t => {
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    const { dir } = makeProject(t, { 'main.js': fixture, 'worker.js': 'throw new Error("wrong local worker");' });
    runBuild(dir, 'main.js', flags);
    const out = join(dir, 'dist');
    const code = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.match(code, /import\(`\$\{[^}]+\}`\)/);
    assert.doesNotMatch(code, /__veinImport|wrong local worker/);
    assert.deepEqual(readdirSync(out).filter(name => name.startsWith('chunk-')), []);
    const context = { URL };
    runInNewContext(code, context, native);
    assert.equal(typeof context.result.then, 'function');
    await assert.rejects(context.result, { code: 'ERR_UNSUPPORTED_ESM_URL_SCHEME' });
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
      const mappings = decodeSourceMapV3(map);
      const source = map.sources.findIndex(name => name.endsWith('/main.js') || name === 'main.js');
      assert.notEqual(source, -1);
      const importCol = fixture.split('\n')[2].indexOf('import');
      const mappedImport = mappings.find(m => m.srcIdx === source && m.origLine === 2 && m.origCol === importCol);
      assert.ok(mappedImport);
      assert.equal(code.split('\n')[mappedImport.genLine].slice(mappedImport.genCol, mappedImport.genCol + 6), 'import');
      assert.equal(map.sourcesContent[source], fixture);
    }
  }
});

test('runtime URL templates and explicit host imports retain native success and failure', async t => {
  const source = [
    'const moduleId = "worker";',
    'const FileAccess = { asBrowserUri(path) { return new URL("data:text/javascript," + path); } };',
    'const url = FileAccess.asBrowserUri(`export default "${moduleId}"`).toString(true);',
    'globalThis.monaco = () => import(`${url}`);',
    'globalThis.bare = () => import(url);',
    'const direct = new URL("data:text/javascript,export default 50");',
    'globalThis.bound = () => import(direct);',
    'const literal = "data:text/javascript,export default 51";',
    'globalThis.literalBinding = () => import(literal);',
    'globalThis.fromBase = base => import(`${base}export default 43`);',
    'globalThis.remote = name => import(`data:text/javascript,export default "${name}"`);',
    'globalThis.object = () => import(new URL("data:text/javascript,export default 44"));',
    'globalThis.href = value => import(value.href);',
    'globalThis.literal = () => import("data:text/javascript,export default 45");',
    'globalThis.optIn = value => import(/* @vite-ignore */ value);',
    'globalThis.failure = () => import(`${"data:text/javascript,throw new Error(\\"runtime unavailable\\")"}`);',
  ].join('\n');
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    const { dir } = makeProject(t, { 'main.js': source });
    runBuild(dir, 'main.js', flags);
    const out = join(dir, 'dist');
    const code = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.doesNotMatch(code, /__veinImport/);
    const context = { URL };
    runInNewContext(code, context, native);
    assert.equal((await context.monaco()).default, 'worker');
    assert.equal((await context.bare()).default, 'worker');
    assert.equal((await context.bound()).default, 50);
    assert.equal((await context.literalBinding()).default, 51);
    assert.equal((await context.fromBase('data:text/javascript,')).default, 43);
    assert.equal((await context.remote('remote')).default, 'remote');
    assert.equal((await context.object()).default, 44);
    assert.equal((await context.href(new URL('data:text/javascript,export default 46'))).default, 46);
    assert.equal((await context.literal()).default, 45);
    assert.equal((await context.optIn('data:text/javascript,export default 47')).default, 47);
    await assert.rejects(context.failure(), /runtime unavailable/);
  }
});

test('native URL imports coexist with ordinary and bounded dynamic dependencies in build and dev', async t => {
  const source = [
    'globalThis.native = value => import(`${value}`);',
    'globalThis.static = () => import("./lazy.js");',
    'globalThis.bounded = name => import(`./locales/${name}.json`);',
    'const base = "./locales";',
    'globalThis.localBase = name => import(`${base}/${name}.json`);',
    'globalThis.localLiteral = () => import(`${"./lazy.js"}`);',
    'globalThis.localDot = name => import(`${"."}/locales/${name}\\x2ejson`);',
    'globalThis.hostBase = base => import(`${base}`);',
  ].join('\n');
  const { dir, startDev } = makeProject(t, {
    'main.js': source,
    'lazy.js': 'export const value = "local";',
    'locales/en.json': '{"value":"en"}',
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', flags);
    const out = join(dir, 'dist');
    const code = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.match(code, /__veinImport/);
    assert.ok(readdirSync(out).some(name => name.startsWith('chunk-')));
    const context = runWithChunks(out, code);
    assert.equal((await context.native('data:text/javascript,export default 48')).default, 48);
    assert.equal((await context.static()).value, 'local');
    assert.equal((await context.bounded('en')).default.value, 'en');
    assert.equal((await context.localBase('en')).default.value, 'en');
    assert.equal((await context.localLiteral()).value, 'local');
    assert.equal((await context.localDot('en')).default.value, 'en');
    assert.equal((await context.hostBase('data:text/javascript,export default 50')).default, 50);
    await assert.rejects(context.bounded('missing'), /Unlinked dynamic import/);
  }
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  const code = await (await dev.get('bundle.js')).text();
  assert.match(code, /import\(`\$\{[^}]+\}`\)/);
  assert.match(code, /__veinImport/);
  const context = runWithChunks(dev.out, code);
  assert.equal((await context.native('data:text/javascript,export default 49')).default, 49);
  assert.equal((await context.static()).value, 'local');
  assert.equal((await context.bounded('en')).default.value, 'en');
  assert.equal((await context.localBase('en')).default.value, 'en');
  assert.equal((await context.localDot('en')).default.value, 'en');
  await assert.rejects(context.bounded('missing'), /Unlinked dynamic import/);
});

test('a URL overwritten in a template or destructuring assignment is no longer a known native import', t => {
  for (const write of ['`${url = path}`', '({url} = obj)', 'for (url of values) {}']) {
    const { dir } = makeProject(t, { 'main.js': `let url = "https://example.test"; ${write}; import(url);` });
    assert.match(runBuild(dir, 'main.js', [], { expectSuccess: false }).stderr, /import\(\) needs a string literal/);
  }
});
