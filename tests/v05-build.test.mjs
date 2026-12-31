import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));

function wideGraph(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, contents) => writeFileSync(join(dir, file), contents);
  const modules = Array.from({ length: 32 }, (_, i) => `m${i}.ts`);
  write('main.js', modules.map(file => `import './${file}';`).join('\n'));
  write('shared.ts', 'globalThis.order = []; export const offset: number = OFFSET;');
  for (const [i, file] of modules.entries()) {
    write(file, `import { offset } from './shared.ts'; globalThis.order.push(offset + ${i});`);
  }
  const build = (...args) => spawnSync(cli, ['build', './main.js', '--define', 'OFFSET=10', ...args], {
    cwd: dir, env: { PATH: '' }, encoding: 'utf8', timeout: 30_000,
  });
  const read = file => readFileSync(join(dir, 'dist', file), 'utf8');
  return { dir, modules, write, build, read };
}

test('explicit worker URLs stay stable and CSS roots share the page asset graph', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `import './second.css'; globalThis.page = true;`);
  write('job.ts', `import { offset } from './shared'; self.postMessage(offset);`);
  write('other.js', `self.postMessage('other');`);
  write('first.css', `@font-face { src: url(font.woff2) }`);
  write('second.css', `body { color: teal }`);
  write('font.woff2', 'font data');
  const result = build('--css', 'first.css', '--css', 'second.css', '--worker', 'js/job.js=job.ts',
    '--worker', 'other.js=other.js', '--hash', '--sourcemap', '--minify');
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest['js/job.js'], 'js/job.js');
  const messages = [];
  for (const name of ['js/job.js', 'other.js']) {
    runInNewContext(read(name), { self: { postMessage: value => messages.push(value) } });
    assert.ok(read(name).endsWith(`//# sourceMappingURL=${basename(name)}.map\n`));
    assert.equal(JSON.parse(read(manifest[`${name}.map`])).file, basename(name));
  }
  assert.deepEqual(messages, [10, 'other']);
  assert.doesNotMatch(read(manifest['bundle.js']), /postMessage/);
  const css = read(manifest['bundle.css']);
  assert.match(css, /@font-face.*body/s);
  assert.equal(css.match(/teal/g).length, 1);
  assert.equal(read(css.match(/url\("(.+?)"\)/)[1]), 'font data');
});

test('lazy file URLs use the script directory and preserve query strings and fragments', async t => {
  const { dir, write, build, read } = wideGraph(t);
  mkdirSync(join(dir, 'fonts'));
  write('main.js', `import './style.css'; globalThis.load = () => import('./fonts/lazy.js');`);
  write('style.css', `@font-face { src: url(my%20font.woff2) }`);
  write('fonts/lazy.js', `export const font = new URL('../my%20font.woff2?v=2#abc', import.meta.url);`);
  const bytes = Buffer.from([0, 255, 2]);
  write('my font.woff2', bytes);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const src = 'https://example.org/static/bundle.js';
  const context = {
    URL, document: { currentScript: { src } }, location: { href: 'https://example.org/page/' },
    __veinLoadChunk: file => runInNewContext(read(file), context),
  };
  runInNewContext(read('bundle.js'), context);
  context.document.currentScript = null;
  const { font } = await context.load();
  assert.ok(font instanceof URL);
  const path = read('bundle.css').match(/url\("(.+?)"\)/)[1];
  assert.equal(font.href, new URL(`${path}?v=2#abc`, src).href);
  assert.deepEqual(readFileSync(join(dir, 'dist', path)), bytes);
});

test('asset queries distinguish URL, text and ordinary file imports', t => {
  const { write, read, build } = wideGraph(t);
  const svg = '<svg title="a &amp; b">\\path\n</svg>\n';
  write('icon.svg', svg);
  write('data.json', '{ "value": 17 }');
  write('main.js', `
    import text from './icon.svg?byContent';
    import url from './icon.svg?byUrl';
    import original from './icon.svg';
    import json from './data.json';
    import raw from './data.json?byContent';
    import resource from './data.json?byUrl';
    globalThis.result = [text, url, original, json.value, raw, resource];
  `);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const context = {};
  runInNewContext(read('bundle.js'), context);
  const [text, url, original, value, raw, resource] = context.result;
  assert.equal(text, svg);
  assert.match(url, /^\.\/assets\/\d+-icon\.svg$/);
  assert.equal(url, original);
  assert.equal(read(url), svg);
  assert.equal(value, 17);
  assert.equal(raw, '{ "value": 17 }');
  assert.equal(read(resource), raw);
});

test('lazy ?url imports copy the original bytes separately from JSON exports', async t => {
  const { write, read, build } = wideGraph(t);
  const raw = '{ "entries": [1, 2] }\n';
  write('news.json', raw);
  write('main.js', `import news from './news.json';
    globalThis.count = news.entries.length;
    globalThis.load = () => import('./news.json?url');`);
  const result = build('--minify', '--hash');
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(read('manifest.json'));
  const context = {
    URL, document: { currentScript: { src: 'https://example.org/static/' + manifest['bundle.js'] } },
    __veinLoadChunk: file => runInNewContext(read(file), context),
  };
  runInNewContext(read(manifest['bundle.js']), context);
  context.document.currentScript = null;
  assert.equal(context.count, 2);
  const { default: url } = await context.load();
  assert.match(url, /^https:\/\/example\.org\/static\/assets\/\d+-news\.json$/);
  assert.equal(read(url.slice('https://example.org/static/'.length)), raw);
});

test('worker paths cannot escape the output or collide with other bundles', t => {
  const { dir, write, build } = wideGraph(t);
  write('main.js', '');
  for (const url of ['../bad.js', '/bad.js', 'a/../bad.js', 'a\\bad.js', 'bundle.js',
    'bundle.12345678.js', 'chunk-foo.js', 'assets/a.js', 'index.html/x.js', 'js/foo.js']) {
    const result = build('--worker', 'js/Foo.js=main.js', '--worker', `${url}=main.js`);
    assert.equal(result.status, 1, url);
    assert.match(result.stderr, /--worker/);
  }
  mkdirSync(join(dir, 'dist'));
  symlinkSync(dir, join(dir, 'dist', 'js'), 'dir');
  const result = build('--worker', 'js/escaped.js=main.js');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(existsSync(join(dir, 'escaped.js')), false);
});

test('parallel reads and scope analysis preserve evaluation order and source IDs', t => {
  const { modules, build, read } = wideGraph(t);
  let previous;
  for (let run = 0; run < 3; run++) {
    const result = build('--sourcemap');
    assert.equal(result.status, 0, result.stderr);
    const script = read('bundle.js');
    const map = read('bundle.js.map');
    const context = {};
    runInNewContext(script, context, { timeout: 3000 });
    assert.deepEqual(Array.from(context.order), modules.map((_, i) => i + 10));
    const { sources, sourcesContent } = JSON.parse(map);
    assert.deepEqual(sources.map(s => basename(s)), ['main.js', ...modules, 'shared.ts']);
    assert.match(sourcesContent.at(-1), /offset: number = OFFSET/);
    if (previous) assert.deepEqual([script, map], previous);
    previous = [script, map];
  }
});

test('a nested resolution error precedes an invalid sibling found by a worker', t => {
  const { write, build } = wideGraph(t);
  write('shared.ts', `import './first-missing.js';`);
  write('m1.ts', Buffer.from([255]));
  const result = build();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot resolve '\.\/first-missing\.js' from '.*shared\.ts'/);
  write('shared.ts', 'export const offset = 1;');
  const invalid = build();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid UTF-8 in .*m1\.ts/);
});

test('parallel wrappers preserve JSX, dynamic imports, cycles and DFS diagnostics', async t => {
  const { dir, write, build, read } = wideGraph(t);
  write('main.js', `globalThis.order = [];
    require('./a'); require('./b'); require('./c'); require('./d');`);
  write('a.js', `exports.id = 'a'; require('./shared'); globalThis.order.push('a');`);
  write('b.js', `require('./shared'); globalThis.order.push(\`b\${<em />.type}\`);`);
  write('c.js', `globalThis.order.push(1 < OFFSET ? '<c>' : 'wrong');`);
  write('d.js', `globalThis.load = () => import /* lazy */ ('./lazy.js');`);
  write('shared.js', `globalThis.order.push('shared:' + require('./a').id);`);
  write('lazy.js', `export const value = 'lazy sentinel';`);
  mkdirSync(join(dir, 'node_modules/react'), { recursive: true });
  write('node_modules/react/jsx-runtime.js', `exports.jsx = type => ({ type });`);
  for (const flags of [[], ['--sourcemap'], ['--minify'], ['--minify', '--sourcemap']]) {
    const result = build('--loader:.js=jsx', ...flags);
    assert.equal(result.status, 0, result.stderr);
    const context = { __veinLoadChunk: file => runInNewContext(read(file), context) };
    const script = read('bundle.js');
    assert.doesNotMatch(script, /lazy sentinel/);
    runInNewContext(script, context);
    assert.deepEqual(Array.from(context.order), ['shared:a', 'a', 'bem', '<c>']);
    assert.equal((await context.load()).value, 'lazy sentinel');
  }
  write('shared.js', `require('./first-missing');`);
  write('b.js', Buffer.from([255]));
  assert.match(build().stderr, /Cannot resolve '\.\/first-missing' from '.*shared\.js'/);
  write('shared.js', `exports.load = () => import('./lazy.js');`);
  write('lazy.js', `import './missing-in-lazy';`);
  assert.match(build('--sourcemap').stderr, /Cannot resolve '\.\/missing-in-lazy' from '.*lazy\.js'/);
  assert.match(build('--minify').stderr, /Cannot resolve '\.\/missing-in-lazy' from '.*lazy\.js'/);
});

test('parallel worker entries resolve their own dependencies and retain worker diagnostics', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `require('./one'); require('./two'); require('./three');
    globalThis.job = require('./job.ts?worker&url');`);
  for (const name of ['one', 'two', 'three']) write(`${name}.js`, `module.exports = '${name}';`);
  write('job.ts', `const value: number = require('./dep'); self.postMessage(value + OFFSET);`);
  write('dep.js', 'module.exports = 32;');
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const result = build(...flags);
    assert.equal(result.status, 0, result.stderr);
    const page = { URL, location: { href: 'https://example.org/bundle.js' } };
    runInNewContext(read('bundle.js'), page);
    const name = basename(page.job);
    const messages = [];
    runInNewContext(read(name), { self: { postMessage: value => messages.push(value) } });
    assert.deepEqual(messages, [42]);
    if (flags.includes('--sourcemap')) {
      assert.deepEqual(JSON.parse(read(`${name}.map`)).sources.map(file => basename(file)), ['job.ts', 'dep.js']);
    }
  }
  write('job.ts', `self.load = () => import('./dep');`);
  assert.match(build().stderr, /Dynamic imports in --worker .*job\.ts.* are not supported/);
});

test('many hashed lazy chunks all load through the emitted manifest', async t => {
  const { modules, write, build, read } = wideGraph(t);
  write('main.js', `globalThis.load = () => Promise.all([${modules.map(name => `import('./${name}')`)}]);`);
  for (const [i, name] of modules.entries()) write(name, `export const value = ${i};`);
  const result = build('--hash', '--minify');
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(read('manifest.json'));
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read(manifest['bundle.js']), ctx);
  assert.deepEqual(Array.from(await ctx.load(), mod => mod.value), modules.map((_, i) => i));
});

test('prefetched static targets stay aligned with expanded requires and lazy imports', async t => {
  const { dir, write, build, read } = wideGraph(t);
  mkdirSync(join(dir, 'parts'));
  write('main.js', `require('./entry'); require('./one'); require('./two'); require('./three');`);
  write('entry.js', `const one = require('./one');
    globalThis.pick = name => [one, require('./parts/' + name + '.js'), require('./two')];
    globalThis.load = () => import('./lazy.js');`);
  write('one.js', 'module.exports = 1;');
  write('two.js', 'module.exports = 2;');
  write('three.js', 'module.exports = 3;');
  write('parts/a.js', 'module.exports = 4;');
  write('parts/b.js', 'module.exports = 5;');
  write('lazy.js', 'export const value = 6;');
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const context = { __veinLoadChunk: file => runInNewContext(read(file), context) };
  runInNewContext(read('bundle.js'), context);
  assert.deepEqual(Array.from(context.pick('b')), [1, 5, 2]);
  assert.equal((await context.load()).value, 6);
});

test('wide wrapper branches drain deferred siblings and keep DFS error order', t => {
  const { modules, write, build, read } = wideGraph(t);
  write('main.js', `globalThis.order = []; ${modules.map(file => `require('./${file}');`).join('\n')}`);
  const leaves = Array.from({ length: 96 }, (_, i) => `leaf${i}.js`);
  write(modules[0], leaves.map(file => `require('./${file}');`).join('\n'));
  for (const file of modules.slice(1)) write(file, `require('./leaf95.js');`);
  for (const [i, file] of leaves.entries()) write(file, `globalThis.order.push(${i});`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const context = {};
  runInNewContext(read('bundle.js'), context);
  assert.deepEqual(Array.from(context.order), leaves.map((_, i) => i));
  write(leaves[80], `require('./missing-first');`);
  write(leaves[90], `require('./missing-second');`);
  assert.match(build('--minify').stderr, /Cannot resolve '\.\/missing-first'/);
});

test('parallel package probes preserve conditions, browser maps and DFS errors', async t => {
  const { dir, modules, write, build, read } = wideGraph(t);
  write('main.js', `globalThis.results = []; ${modules.map(file => `require('./${file}');`).join('\n')}`);
  write('package.json', JSON.stringify({ imports: { '#lib/*': 'dual/*' } }));
  mkdirSync(join(dir, 'node_modules/dual'), { recursive: true });
  write('node_modules/dual/package.json', JSON.stringify({
    exports: { './entry': { source: { require: './cjs.js', import: './esm.js' }, default: null } },
    browser: { './esm.js': './web.js' },
  }));
  write('node_modules/dual/esm.js', `throw new Error('not redirected');`);
  write('node_modules/dual/web.js', `export const value = 'web';`);
  write('node_modules/dual/cjs.js', `exports.value = 'cjs';`);
  for (const file of modules) {
    write(file, `globalThis.results.push(require('#lib/entry').value);
      globalThis.load = () => import('dual/entry');`);
  }
  const result = build('--minify', '--condition=source');
  assert.equal(result.status, 0, result.stderr);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  assert.deepEqual(Array.from(ctx.results), modules.map(() => 'cjs'));
  assert.equal((await ctx.load()).value, 'web');
  write(modules[0], `require('#lib/first');`);
  write(modules[1], `require('dual/second');`);
  assert.match(build().stderr, /Cannot resolve export '\.\/first'/);
});

test('parallel file probes respect browser redirection on static and lazy edges', async t => {
  const { dir, write, build, read } = wideGraph(t);
  mkdirSync(join(dir, 'sub'));
  write('package.json', JSON.stringify({ browser: {
    './server.js': './middle.js', './middle.js': './browser.js', './disabled.js': false,
  } }));
  write('main.js', `require('./a'); require('./b'); require('./c'); require('./sub/d');`);
  write('a.js', `globalThis.load = () => import('./server.js');`);
  write('b.js', `globalThis.disabled = require('./disabled.js');`);
  write('c.js', `globalThis.value = require('./middle.js').value;
    globalThis.server = require('local/server.js');`);
  write('sub/d.js', `globalThis.aliased = require('local/middle.js').value;
    globalThis.aliasedLoad = () => import('local/server.js');`);
  for (const name of ['server', 'middle', 'disabled']) write(`${name}.js`, `require('./missing');`);
  write('browser.js', `export const value = 42;`);
  const result = build('--sourcemap', '--alias', 'local=.');
  assert.equal(result.status, 0, result.stderr);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  assert.equal(ctx.value, 42);
  assert.equal(ctx.aliased, 42);
  assert.equal(ctx.server.value, 42);
  assert.equal(await ctx.aliasedLoad(), ctx.server);
  assert.deepEqual(Object.keys(ctx.disabled), []);
  assert.equal((await ctx.load()).value, 42);
});

test('compact wrappers follow live bindings through barrels without keeping shadowed or dead functions', t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import './setup'; import { run, current } from './barrel';
    globalThis.result = [current, run(), current, globalThis.calls];`);
  write('setup.js', `module.exports = globalThis.calls = [];`);
  write('barrel.js', `export * from './named';`);
  write('named.js', `import { tick, unused } from './store';
    export { tick as run, unused }; export { value as current } from './store';`);
  write('store.js', `export let value = 1;
    export const init = globalThis.calls.push('init');
    export class Effect { static { globalThis.calls.push('class'); } }
    function helper() { return ++value; }
    export function tick(unused = 'ok') { return \`\${unused}:\${helper()}\`; }
    export function unused() { return hidden(); }
    function hidden() { return 'DEAD_FUNCTION_BODY'; }`);
  for (const flags of [[], ['--minify', '--sourcemap'], ['--minify']]) {
    const result = build(...flags);
    assert.equal(result.status, 0, result.stderr);
    const script = read('bundle.js');
    const ctx = {};
    runInNewContext(script, ctx);
    assert.deepEqual(structuredClone(ctx.result), [1, 'ok:2', 2, ['init', 'class']]);
    if (flags.length) assert.doesNotMatch(script, /DEAD_FUNCTION_BODY|"unused"/);
    else assert.match(script, /DEAD_FUNCTION_BODY/);
    if (flags.includes('--sourcemap') && flags.includes('--minify')) {
      const map = JSON.parse(read('bundle.js.map'));
      assert.ok(map.sourcesContent.some(source => source.includes('DEAD_FUNCTION_BODY')));
    }
  }
});

test('compact wrappers omit only inert, side-effect-free re-export branches after resolution', t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":["./keep.js"]}');
  write('main.js', `import { hot } from './barrel'; require('./shim'); globalThis.result = hot;`);
  write('shim.js', 'module.exports = {};');
  write('barrel.js', `export { first } from './mid'; export { second } from './mid';
    export { hot } from './hot'; export { unused } from './hot';
    export { keep } from './keep'; export { last } from './cold';`);
  write('hot.js', 'export const hot = 42; export const unused = 0;');
  write('mid.js', `export { first, second } from './leaf';`);
  write('leaf.js', `export const first = 'COLD_LEAF'; export const second = 1;`);
  write('cold.js', `export const last = 'COLD_LAST';`);
  write('keep.js', `export const keep = 'PRESERVE_FILE';`);
  const run = (expected, ...args) => {
    const result = build('--minify', ...args);
    assert.equal(result.status, 0, result.stderr);
    const code = read('bundle.js');
    // Count executed ESM factories without adding effects to the input.
    // The pure export values themselves need not survive statement pruning.
    const evaluated = new Set();
    const ctx = { Object: class extends Object {
      static defineProperty(target, key, descriptor) {
        if (key === '__esModule') evaluated.add(target);
        return Object.defineProperty(target, key, descriptor);
      }
    } };
    runInNewContext(code, ctx);
    assert.equal(ctx.result, 42);
    assert.equal(evaluated.size, expected.length);
    assert.ok(code.includes("require('./barrel')"));
    const requests = [...code.matchAll(/require\((\d+)\)/g)].map(match => Number(match[1]));
    if (args.length) {
      for (const path of expected.slice(2)) {
        assert.ok(code.includes(path === 'leaf' ? 'require(0)' : `require('./${path}')`), path);
      }
    } else {
      // Repeated re-exports share a slot, including after removing mid.
      assert.deepEqual(requests, expected.includes('mid') ? [0, 0, 1, 1, 2, 3, 0] :
        expected.includes('keep') ? [0, 0, 1] : [0]);
    }
    return code;
  };
  const retained = ['main', 'barrel', 'hot', 'keep'];
  const all = [...retained, 'mid', 'leaf', 'cold'];
  const script = run(retained);
  assert.doesNotMatch(script, /COLD_LEAF|COLD_LAST|\.\/(?:mid|leaf|cold)/);
  assert.doesNotMatch(script, /PRESERVE_FILE/);
  const mapped = run(retained, '--sourcemap');
  assert.doesNotMatch(mapped, /COLD_LEAF|COLD_LAST|\.\/(?:mid|leaf|cold)/);
  assert.doesNotMatch(mapped, /PRESERVE_FILE/);
  write('package.json', '{}');
  run(all);
  assert.doesNotMatch(run(all, '--sourcemap'), /COLD_LEAF/);
  assert.ok(JSON.parse(read('bundle.js.map')).sourcesContent.some(source => source.includes('COLD_LEAF')));
  write('package.json', '{"sideEffects":false}');
  write('barrel.js', `export { first } from './mid'; export { hot } from './hot';
    export { second } from './mid'; export { last } from './cold'; export const end = 1;`);
  assert.doesNotMatch(run(['main', 'barrel', 'hot']), /COLD_LEAF|COLD_LAST/);
  assert.doesNotMatch(run(['main', 'barrel', 'hot'], '--sourcemap'), /COLD_LEAF|COLD_LAST/);
  write('leaf.js', `export { first, second } from './missing';`);
  assert.match(build('--minify').stderr, /Cannot resolve '\.\/missing' from '.*leaf\.js'/);
});

test('compact factories keep line comments and separate static and repeated lazy keys', async t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `
    globalThis.sum = require('./a') + require('./b');
    globalThis.load = () => Promise.all([import('./x'), import('./x'), import('./y')]);`);
  write('a.js', `module.exports = 11; //! keep`);
  write('b.js', `module.exports = 31;`);
  write('x.js', `export const value = 1;`);
  write('y.js', `export const value = 2;`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  assert.match(script, /0:\[function\(module,exports,require\)\{\n/);
  assert.match(script, /\/\/! keep\n\},\{\}\],/);
  assert.match(script, /\},\{\["\.\/a"\]:\d+,\["\.\/b"\]:\d+\},\{\["\.\/x"\]:\[\d+,\[\d+\]\],\["\.\/y"\]:\[\d+,\[\d+\]\]\}\],/);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(script, ctx);
  assert.equal(ctx.sum, 42);
  const [x, again, y] = await ctx.load();
  assert.equal(x, again);
  assert.equal(x.value + y.value, 3);
});

test('compact wrappers can remove their only slot without dropping the factory', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `globalThis.result = require('./entry').value;`);
  write('entry.js', `import { unused } from './cold'; export const value = 42;`);
  write('cold.js', `export const unused = 'COLD';`);
  for (const sideEffects of [true, false]) {
    write('package.json', JSON.stringify({ sideEffects }));
    const result = build('--minify');
    assert.equal(result.status, 0, result.stderr);
    const code = read('bundle.js');
    assert.doesNotMatch(code, /\.\/cold/);
    assert.equal(code.includes('require(0)'), sideEffects);
    const ctx = {};
    runInNewContext(code, ctx);
    assert.equal(ctx.result, 42);
  }
});

test('compact static slots follow retained loads and defer the JSX runtime in a lazy factory', async t => {
  const { dir, write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `globalThis.load = () => import('./view.jsx');`);
  write('view.jsx', `
    import { unused } from './unused';
    import { value } from './first-dependency';
    import { other } from './other';
    import { suffix } from './second-dependency';
    export function render() { return [value, suffix, <a />, <b />, <c />]; }`);
  write('unused.js', 'export const unused = 12;');
  write('other.js', 'export const other = 13;');
  write('first-dependency.js', `export const value = 'first';`);
  write('second-dependency.js', `export const suffix = 'second';`);
  mkdirSync(join(dir, 'node_modules/react'), { recursive: true });
  write('node_modules/react/jsx-runtime.js', `globalThis.starts++; exports.jsx = type => type;`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const chunk = read('chunk-view.js');
  assert.doesNotMatch(chunk, /first-dependency|second-dependency|react\/jsx-runtime/);
  const ctx = { starts: 0, __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  const view = await ctx.load();
  assert.equal(ctx.starts, 0);
  assert.deepEqual(Array.from(view.render()), ['first', 'second', 'a', 'b', 'c']);
  assert.equal(ctx.starts, 1);
});

test('short JSX calls keep their slot across repeated, removed and late imports', t => {
  const { dir, write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `globalThis.view = require('./view.jsx');`);
  write('view.jsx', `
    import { unused } from './cold';
    import { first } from './letters';
    export const render = () => [first, <a />, second, <b />, last];
    import { second } from './letters';
    import { last } from './last';`);
  write('cold.js', `export const unused = 'COLD';`);
  write('letters.js', `events.push('letters'); export const first = 1, second = 2;`);
  write('last.js', `events.push('last'); export const last = 3;`);
  mkdirSync(join(dir, 'node_modules/react'), { recursive: true });
  write('node_modules/react/jsx-runtime.js', `events.push('jsx'); exports.jsx = type => type;`);
  for (const flags of [[], ['--sourcemap']]) {
    const result = build('--minify', ...flags);
    assert.equal(result.status, 0, result.stderr);
    const script = read('bundle.js');
    assert.doesNotMatch(script, /COLD|\.\/cold/);
    if (!flags.length) assert.doesNotMatch(script, /\.\/letters|react\/jsx-runtime|\.\/last/);
    const ctx = { events: [] };
    runInNewContext(script, ctx);
    assert.deepEqual(ctx.events, ['letters', 'last']);
    assert.deepEqual(Array.from(ctx.view.render()), [1, 'a', 2, 'b', 3]);
    assert.deepEqual(ctx.events, ['letters', 'last', 'jsx']);
  }
});

test('compact factories keep string keys when a lexical arrow exposes the loader', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `require('./entry');`);
  write('entry.js', `import './first'; import './second'; globalThis.lookup = () => arguments[2];`);
  write('first.js', `module.exports = 'a';`);
  write('second.js', `module.exports = 'b';`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const ctx = {};
  runInNewContext(read('bundle.js'), ctx);
  const lookup = ctx.lookup();
  assert.equal(lookup('./second'), 'b');
  for (const key of ['0', 0, 'length', '__proto__']) {
    assert.throws(() => lookup(key), /Unlinked dependency/);
  }
});

test('lazy and CommonJS consumers keep cold barrel exports and split chunks omit unreachable factories', async t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import { hot } from './barrel'; globalThis.hot = hot;
    globalThis.load = () => import('./barrel'); globalThis.other = () => import('./other');`);
  write('barrel.js', `export { hot } from './hot'; export { cold } from './cold';`);
  write('hot.js', `export const hot = 1;`);
  write('cold.js', `export const cold = 'still live';`);
  write('other.js', `import { unused } from './unused'; export const ok = 2;`);
  write('unused.js', `export const unused = 'COLD_CHUNK';`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(read('chunk-other.js'), /COLD_CHUNK|\.\/unused/);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  assert.equal(ctx.hot, 1);
  assert.equal((await ctx.load()).cold, 'still live');
  assert.equal((await ctx.other()).ok, 2);
  write('main.js', `import { hot } from './barrel'; globalThis.keys = Object.keys(require('./barrel'));`);
  const common = build('--minify');
  assert.equal(common.status, 0, common.stderr);
  runInNewContext(read('bundle.js'), ctx);
  assert.deepEqual(Array.from(ctx.keys), ['hot', 'cold']);
});

test('unused wrapped re-exports keep transitive effects, exceptions and evaluation order', t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import { hot } from './barrel'; globalThis.result = hot; require('./shim');`);
  write('shim.js', 'module.exports = {};');
  write('barrel.js', `export { cold } from './mid'; export { hot } from './hot';`);
  write('mid.js', `export { cold } from './polyfill';`);
  write('polyfill.js', `globalThis.events.push('once'); export const cold = fail();`);
  write('hot.js', `import './polyfill'; globalThis.events.push('hot'); export const hot = 1;`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  const events = [];
  assert.throws(() => runInNewContext(script, { events, fail() { throw Error('first'); } }), /first/);
  assert.deepEqual(events, ['once']);
  const ctx = { events: [], fail: () => 0 };
  runInNewContext(script, ctx);
  assert.deepEqual(ctx.events, ['once', 'hot']);
});

test('wrapped ESM keeps observable CommonJS exports even with nested shadowing and lexical arrows', t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import './mixed'; import './lexical'; import './args';
    import { used } from './required';
    globalThis.required = [used, Object.keys(require('./required'))];`);
  write('mixed.js', `export const used = 1; export function extra() { return 2; }
    function local(module) { return Object.keys(module.exports); }
    function observe() { return Object.keys(module["exports"]); }
    globalThis.mixed = [local({exports:{other:0}}), observe()];`);
  write('lexical.js', `export const extra = 1;
    globalThis.lexical = (() => { return Object.keys(this); })();`);
  write('args.js', `export const extra = 1;
    globalThis.args = (() => Object.keys(arguments[1]))();`);
  write('required.js', `export const used = 3; export const extra = 4;`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const ctx = {};
  runInNewContext(read('bundle.js'), ctx);
  assert.deepEqual(structuredClone(ctx.mixed), [['other'], ['used', 'extra']]);
  assert.deepEqual(Array.from(ctx.lexical), ['extra']);
  assert.deepEqual(Array.from(ctx.args), ['extra']);
  assert.deepEqual(structuredClone(ctx.required), [3, ['used', 'extra']]);
});

test('compact data tables group private literal leaves without crossing chunk or worker boundaries', async t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `globalThis.load = () => import('./table');`);
  write('job.js', `import table from './table'; require('./shim'); globalThis.table = table;`);
  write('shim.js', 'module.exports = {};');
  write('en.js', 'var data = {}; data = { ok: `Yes` }; export { data as default };');
  write('fr.js', `const data = { ok: 'Oui' }; export { data as default };`);
  write('table.js', `import en from './en'; import fr from './fr';
    var table = {}; table = { en, fr, again: en }; export { table as default };`);
  for (const flags of [[], ['--sourcemap']]) {
    const result = build('--minify', '--worker', 'job.js=job.js', ...flags);
    assert.equal(result.status, 0, result.stderr);
    const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
    runInNewContext(read('bundle.js'), ctx);
    const worker = {};
    runInNewContext(read('job.js'), worker);
    for (const table of [(await ctx.load()).default, worker.table]) {
      assert.equal(table.en.ok, 'Yes');
      assert.equal(table.fr.ok, 'Oui');
      assert.equal(table.en, table.again);
    }
    for (const file of ['chunk-table.js', 'job.js']) {
      assert.doesNotMatch(read(file), /\.\/en/);
      if (flags.length) {
        const map = JSON.parse(read(`${file}.map`));
        assert.ok(map.mappings);
        assert.ok(map.sources.some(path => path.endsWith('/en.js')));
      }
    }
  }
  write('main.js', `globalThis.load = () => import('./table'); globalThis.en = () => import('./en');`);
  assert.equal(build('--minify').status, 0);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  assert.equal((await ctx.load()).default.en, (await ctx.en()).default);
  write('main.js', `globalThis.load = () => import('./table');`);
  write('fr.js', 'const data = { ok: `${globalThis.calls++}` }; export { data as default };');
  assert.equal(build('--minify').status, 0);
  const dynamic = { calls: 0, __veinLoadChunk: file => runInNewContext(read(file), dynamic) };
  runInNewContext(read('bundle.js'), dynamic);
  assert.equal(dynamic.calls, 0);
  assert.equal((await dynamic.load()).default.fr.ok, '0');
  assert.equal((await dynamic.load()).default.fr.ok, '0');
  assert.equal(dynamic.calls, 1);
});

test('compact factories share namespace code locally in a lazy chunk and a standalone worker', async t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `globalThis.load = () => import('./views');`);
  write('state.js', `exports.value = 1; exports.args = arguments.length;
    exports.sloppy = (function () { return this === globalThis; })();`);
  const views = Array.from({ length: 8 }, (_, i) => {
    write(`view${i}.js`, `import * as state from './state'; export function get() { return state; }`);
    return `import { get as get${i} } from './view${i}';`;
  });
  write('views.js', `${views.join('\n')}
    export const list = [${views.map((_, i) => `get${i}()`).join(',')}];`);
  write('job.js', `import { list } from './views'; globalThis.list = list;`);
  for (const flags of [[], ['--sourcemap']]) {
    const result = build('--minify', '--worker', 'job.js=job.js', ...flags);
    assert.equal(result.status, 0, result.stderr);
    const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
    runInNewContext(read('bundle.js'), ctx);
    const worker = {};
    runInNewContext(read('job.js'), worker);
    for (const list of [(await ctx.load()).list, worker.list]) {
      assert.equal(list.length, 8);
      assert.equal(list[0].args, 3);
      assert.equal(list[0].sloppy, true);
      assert.notEqual(list[0], list[1]);
      list[0].default.value++;
      assert.ok(list.every(ns => ns.value === 2));
    }
    for (const file of ['job.js', 'chunk-views.js']) {
      assert.equal(read(file).match(/\.__esModule\)return/g)?.length, flags.length ? 8 : 1);
      if (flags.length) assert.ok(JSON.parse(read(`${file}.map`)).mappings);
    }
  }
});

test('shared helpers cannot shadow free identifiers or names read by direct eval', t => {
  const { write, build, read } = wideGraph(t);
  write('state.js', `module.exports = { value: 1 };`);
  write('observe.js', `globalThis.observed = eval('__v' + 'NS');`);
  const imports = Array.from({ length: 18 }, (_, i) => {
    write(`use${i}.js`, `import state from './state'; export const value = state.value;
      ${i === 8 ? 'globalThis.free = __vNS;' : ''}`);
    return `import './use${i}';`;
  });
  imports.splice(10, 0, `import './observe';`);
  write('main.js', imports.join('\n'));
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const ctx = { __vNS: 42 };
  runInNewContext(read('bundle.js'), ctx);
  assert.equal(ctx.free, 42);
  assert.equal(ctx.observed, 42);
});

test('split wrappers preserve namespace escapes, cycles, overlapping stars and lazy exports', async t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import * as ns from './namespace'; import { read } from './cycle';
    import { same } from './stars'; import { active } from './lazy';
    globalThis.result = [ns, read(), same, active]; globalThis.load = () => import('./lazy');`);
  write('namespace.js', `export let first = 1; export function second() { return first; }`);
  write('cycle.js', `import { next } from './next'; export function read() { return next(); }
    export function endpoint() { return 'cycle'; }`);
  write('next.js', `import { endpoint } from './cycle'; export function next() { return endpoint(); }`);
  write('stars.js', `export * from './left'; export * from './right';`);
  write('left.js', `export const same = 'left';`);
  write('right.js', `export const same = 'right';`);
  write('lazy.js', `export const active = 'yes'; export function later() { return 'later'; }`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const ctx = { __veinLoadChunk: file => runInNewContext(read(file), ctx) };
  runInNewContext(read('bundle.js'), ctx);
  assert.deepEqual(Object.keys(ctx.result[0]), ['first', 'second']);
  assert.equal(ctx.result[0].second(), 1);
  assert.deepEqual(Array.from(ctx.result).slice(1), ['cycle', 'left', 'yes']);
  assert.equal((await ctx.load()).later(), 'later');
});

test('cycles and class receivers keep their factories without exposing unrelated imports', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `import { read } from './cycle'; import { View } from './view';
    globalThis.result = [read(), new View().get(), View.snapshot];`);
  write('cycle.js', `import { next } from './next'; import { value } from './barrel';
    export function read() { return next() + value; }
    export function retained() { return 'retained-in-cycle'; }`);
  write('next.js', `import { retained } from './cycle'; export function next() { return retained(); }`);
  write('view.js', `import { value } from './barrel';
    export class View {
      field = value;
      get = () => this.field;
      static snapshot = Object.keys(this);
    }
    export const visible = 2;
    globalThis.selfKeys = (() => Object.keys(this))();`);
  write('barrel.js', `import * as icons from './icons'; export { icons };
    export const value = 7; export const dead = 'unused-barrel';`);
  write('icons.js', `globalThis.effects++; export const hidden = 'unused-icons';`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  assert.doesNotMatch(script, /unused-barrel|unused-icons/);
  const ctx = { effects: 0 };
  runInNewContext(script, ctx);
  assert.deepEqual(structuredClone(ctx.result), ['retained-in-cycle7', 7, []]);
  assert.deepEqual(Array.from(ctx.selfKeys), ['View', 'visible']);
  assert.equal(ctx.effects, 1);
});

test('static blocks bind class names, rewrite imports and keep var shadows local', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `import { Value } from './value'; require('./shim');
    class Container {
      static { this.instance = new Container(); }
      static { this.before = typeof Value; var Value = 3; this.local = Value; }
      static { this.read = () => new Value().number; }
      static { const Value = 4; this.other = Value; }
    }
    globalThis.result = [Container.instance instanceof Container, Container.before,
      Container.local, Container.read(), Container.other, new Value().number];`);
  write('value.js', `export class Value { number = 7; }`);
  write('shim.js', '');
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const result = build(...flags);
    assert.equal(result.status, 0, result.stderr);
    const ctx = {};
    runInNewContext(read('bundle.js'), ctx);
    assert.deepEqual(Array.from(ctx.result), [true, 'undefined', 3, 7, 4, 7]);
  }
});

test('class receivers permit pruning but computed keys still observe the factory', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `import { View } from './view'; import { Keys } from './keys'; require('./shim');
    globalThis.result = [new View().read(), View.tag, Object.getOwnPropertyNames(Keys.prototype)];`);
  write('shim.js', '');
  write('view.js', `export const unused = 'dead-class-export';
    export class View {
      field = 7;
      get = () => this.field;
      static { this.tag = 'ready'; }
      read(x = this.get()) { return x; }
    }`);
  write('keys.js', `export class Keys { [Object.keys(this).join(':')]() {} }
    export const visible = 1;`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  const ctx = {};
  runInNewContext(script, ctx);
  assert.deepEqual(structuredClone(ctx.result), [7, 'ready', ['constructor', 'Keys:visible']]);
  assert.doesNotMatch(script, /dead-class-export/);
});

test('literal namespace reads narrow demand but calls, escapes and dynamic keys expose the namespace', t => {
  const { write, build, read } = wideGraph(t);
  write('shim.js', '');
  write('lib.js', `export let value = 1; export function bump() { value++; }
    export const extra = 'namespace-extra'; export function keys() { return Object.keys(this); }`);
  const run = body => {
    write('main.js', `import * as ns from './lib'; require('./shim'); ${body}`);
    const result = build('--minify');
    assert.equal(result.status, 0, result.stderr);
    const ctx = { key: 'extra' };
    const script = read('bundle.js');
    runInNewContext(script, ctx);
    return { result: structuredClone(ctx.result), script };
  };
  const literal = run(`const bump = ns.bump; bump(); globalThis.result = [ns.value, ns['value']];`);
  assert.deepEqual(literal.result, [2, 2]);
  assert.doesNotMatch(literal.script, /namespace-extra/);
  const nested = run('const bump = ns.bump; bump(); globalThis.result = `a${ns.value}:${`b${ns["value"]}`}`;');
  assert.equal(nested.result, 'a2:b2');
  assert.doesNotMatch(nested.script, /namespace-extra/);
  for (const expression of ['Object.keys(ns)', '(ns.keys)()', 'ns["keys"]?.()', 'ns.keys``']) {
    assert.deepEqual(run(`globalThis.result = ${expression};`).result, ['value', 'bump', 'extra', 'keys']);
    assert.equal(run('globalThis.result = `${' + expression + '}`;').result, 'value,bump,extra,keys');
  }
  assert.equal(run(`globalThis.result = ns[globalThis.key];`).result, 'namespace-extra');
  assert.equal(run('globalThis.result = `${ns[globalThis.key]}`;').result, 'namespace-extra');
});

test('named reads in template expressions keep live imports without retaining unrelated exports', t => {
  const { write, build, read } = wideGraph(t);
  write('shim.js', '');
  write('lib.js', `export let value = 1; export function bump() { value++; }
    export const extra = 'unused-template-export';`);
  write('main.js', "import { value as v, bump } from './lib'; require('./shim');" +
    'globalThis.result = `${v}:${(bump(), v)}:${(v => `${v}`)(3)}`;');
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  const ctx = {};
  runInNewContext(script, ctx);
  assert.equal(ctx.result, '1:2:3');
  assert.doesNotMatch(script, /unused-template-export/);
});

test('compact star barrels preserve load order and forward live, unambiguous exports', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `import { value, bump } from './stars'; require('./shim');
    globalThis.before = value; bump(); globalThis.after = value;`);
  write('shim.js', 'module.exports = {};');
  write('stars.js', `export * from './left'; export * from './right';`);
  write('left.js', `globalThis.order = ['left']; export let value = 1;
    export function bump() { value++; } export const unused = 'unused-left';`);
  write('right.js', `globalThis.order.push('right'); export const other = 'unused-right';`);
  const result = build('--minify');
  assert.equal(result.status, 0, result.stderr);
  const script = read('bundle.js');
  assert.doesNotMatch(script, /unused-left|unused-right/);
  const ctx = {};
  runInNewContext(script, ctx);
  assert.deepEqual(Array.from(ctx.order), ['left', 'right']);
  assert.deepEqual([ctx.before, ctx.after], [1, 2]);

  write('main.js', `globalThis.keys = Object.keys(require('./stars'));`);
  write('right.js', `Object.defineProperty(exports, 'other', { enumerable: true, get() { throw Error('early'); } });`);
  assert.equal(build('--minify').status, 0);
  const observed = {};
  runInNewContext(read('bundle.js'), observed);
  assert.deepEqual(Array.from(observed.keys), ['value', 'bump', 'unused', 'other']);
});

test('a worker and a page can demand different bindings from the same wrapped module', t => {
  const { write, build, read } = wideGraph(t);
  write('package.json', '{"sideEffects":false}');
  write('main.js', `import { page } from './shared.js'; globalThis.result = page();`);
  write('job.js', `import { job } from './shared.js'; self.postMessage(job());`);
  write('shared.js', `import './shim';
    export function job() { return 'WORKER_ONLY'; }
    export function page() { return 'PAGE_ONLY'; }`);
  write('shim.js', `module.exports = {};`);
  const result = build('--minify', '--worker', 'job.js=job.js');
  assert.equal(result.status, 0, result.stderr);
  const ctx = {};
  const messages = [];
  runInNewContext(read('bundle.js'), ctx);
  runInNewContext(read('job.js'), { self: { postMessage: value => messages.push(value) } });
  assert.equal(ctx.result, 'PAGE_ONLY');
  assert.deepEqual(messages, ['WORKER_ONLY']);
  assert.doesNotMatch(read('bundle.js'), /WORKER_ONLY/);
  assert.doesNotMatch(read('job.js'), /PAGE_ONLY/);
});

test('parallel wrappers keep imports aligned after hot, URL and define rewrites', t => {
  const { write, build, read } = wideGraph(t);
  write('main.js', `globalThis.values = [require('./hot'), require('./url'), require('./define'), require('./plain')];`);
  write('hot.js', 'module.exports = `${import.meta.hot}:${require("./plain")}`;');
  write('url.js', `module.exports = [import.meta.hot, import.meta.url, require('./plain')];`);
  write('define.js', `module.exports = import.meta.hot ? 0 : OFFSET + require('./plain');`);
  write('plain.js', `module.exports = 2 < 3 ? 7 : 0;`);
  for (const flags of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    const result = build('--loader:.js=jsx', ...flags);
    assert.equal(result.status, 0, result.stderr);
    const context = { location: { href: 'https://example.test/bundle.js' } };
    runInNewContext(read('bundle.js'), context);
    assert.deepEqual(structuredClone(context.values), [
      'undefined:7', [undefined, context.location.href, 7], 17, 7,
    ]);
  }
});

test('prefetched modules can switch to wrappers and split imports after comments or Unicode space', t => {
  const { write, build, read } = wideGraph(t);
  write('m1.ts', `globalThis.load = () => import /* split */ ('./lazy.js');`);
  write('m2.ts', 'globalThis.other = () => `${import\u00a0("./other.js")}`;');
  write('lazy.js', 'export const value = "lazy sentinel";');
  write('other.js', 'export const value = "other sentinel";');
  const result = build('--sourcemap');
  assert.equal(result.status, 0, result.stderr);
  assert.match(read('chunk-lazy.js'), /lazy sentinel/);
  assert.match(read('chunk-other.js'), /other sentinel/);
  assert.doesNotMatch(read('bundle.js'), /lazy sentinel|other sentinel/);
});
