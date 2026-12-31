import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { constants, createContext, runInContext, runInNewContext } from 'node:vm';
import { cli, makeProject, runBuild, standaloneEnv, writeFiles } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';
import project from '../package.json' with { type: 'json' };

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

function runWithChunkLoader(outDir, entryFile = 'bundle.js') {
  const absOut = resolve(outDir);
  const loadedChunks = [];
  const scripts = [];

  const sandbox = {
    URL,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    location: {
      origin: 'http://127.0.0.1',
      href: 'http://127.0.0.1/index.html',
      pathname: '/index.html',
    },
  };
  const ctx = createContext(sandbox);
  sandbox.window = ctx;
  sandbox.self = ctx;

  function makeElement(tag) {
    const attrs = new Map();
    const listeners = new Map();
    let srcValue = '';
    const el = {
      tagName: String(tag).toUpperCase(),
      async: false,
      type: '',
      charset: '',
      onload: null,
      onerror: null,
      get src() { return srcValue; },
      set src(val) {
        srcValue = String(val);
        attrs.set('src', srcValue);
      },
      setAttribute(name, val) {
        const key = String(name).toLowerCase();
        const str = String(val);
        attrs.set(key, str);
        if (key === 'src') srcValue = str;
      },
      getAttribute(name) {
        return attrs.get(String(name).toLowerCase()) ?? null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatch(type, event = {}) {
        const handler = el[`on${type}`];
        if (typeof handler === 'function') handler(event);
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
      },
    };
    return el;
  }

  function appendChild(el) {
    if (el && el.tagName === 'SCRIPT' && el.src) {
      scripts.push(el);
      const url = new URL(el.src, 'http://127.0.0.1/');
      const rel = url.pathname.replace(/^\/+/, '');
      const full = resolve(absOut, rel);
      setImmediate(() => {
        if (!full.startsWith(absOut + sep) || !existsSync(full)) {
          el.dispatch('error', { target: el, message: `Missing chunk: ${el.src}` });
          return;
        }
        try {
          loadedChunks.push(rel);
          const code = readFileSync(full, 'utf8');
          const prevCurrent = sandbox.document.currentScript;
          sandbox.document.currentScript = el;
          try {
            runInContext(code, ctx, { filename: rel, timeout: 5000 });
          } finally {
            sandbox.document.currentScript = prevCurrent;
          }
          el.dispatch('load', { target: el });
        } catch (err) {
          el.dispatch('error', { target: el, error: err });
        }
      });
    }
    return el;
  }

  const head = { appendChild, append: appendChild, removeChild: () => {} };
  const body = { appendChild, append: appendChild, removeChild: () => {} };
  sandbox.document = {
    baseURI: 'http://127.0.0.1/',
    currentScript: null,
    head,
    body,
    documentElement: { appendChild, append: appendChild },
    createElement: makeElement,
    getElementsByTagName(name) {
      const lower = String(name).toLowerCase();
      if (lower === 'head') return [head];
      if (lower === 'body') return [body];
      if (lower === 'script') return scripts;
      return [];
    },
    querySelector(selector) {
      if (selector === 'head') return head;
      if (selector === 'body') return body;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'script') return scripts;
      return [];
    },
  };

  const entryCode = readFileSync(join(absOut, entryFile), 'utf8');
  runInContext(entryCode, ctx, { filename: entryFile, timeout: 5000 });
  return { ctx, loadedChunks };
}

function calcStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  return { median, p95, min: sorted[0], max: sorted[sorted.length - 1] };
}

test('CLI version matches the package without a PATH', () => {
  const result = spawnSync(cli, ['--version'], {
    env: standaloneEnv,
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, `${project.name} ${project.version}\n`);
});

test('browser maps replace package entries, files and dependencies only in their scope in build and dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `globalThis.result = [require('ui/'), require('ui/lib/node'), require('util'), require('custom'), require('virtual:local')];`,
    'package.json': JSON.stringify({ browser: { custom: false, 'virtual:local': false } }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { custom: ['./custom.js'] } } }),
    'custom.js': `module.exports = 'ts';`,
    'local.js': `module.exports = 'virtual';`,
    'node_modules/ui/package.json': JSON.stringify({
      module: 'lib/server.js',
      browser: {
        './lib/server.js': './lib/client.js',
        './lib/node.js': './web.js',
        './lib/disabled.js': false,
        util: false,
        helper: 'other',
      },
    }),
    'node_modules/ui/lib/server.js': `require('server-only');`,
    'node_modules/ui/lib/client.js': `module.exports = [require('./node'), require('helper'), Object.keys(require('util')).length, Object.keys(require('./disabled')).length];`,
    'node_modules/ui/lib/node.js': `require('server-only');`,
    'node_modules/ui/lib/disabled.js': `require('server-only');`,
    'node_modules/ui/web.js': `module.exports = 'web';`,
    'node_modules/other/index.js': `module.exports = require('util');`,
    'node_modules/util/index.js': `module.exports = 'real';`,
  });
  const flags = ['--virtual', 'virtual:local=local.js', '--sourcemap'];
  const check = out => assert.deepEqual(structuredClone(runWithChunkLoader(out).ctx.result),
    [['web', 'real', 0, 0], 'web', 'real', 'ts', 'virtual']);
  for (const mode of [[], ['--minify']]) {
    runBuild(dir, 'main.js', [...flags, ...mode]);
    check(join(dir, 'dist'));
  }
  const dev = await startDev('main.js', flags);
  check(dev.out);
});

test('browser maps report missing replacements and cycles without falling back to server files', t => {
  const { dir } = makeProject(t, {
    'main.js': `require('pkg');`,
    'node_modules/pkg/index.js': `module.exports = 1;`,
    'node_modules/pkg/web.js': `module.exports = 2;`,
  });
  for (const [browser, error] of [
    [{ './index.js': './missing.js' }, /Cannot resolve browser target '.\/missing.js'/],
    [{ './index.js': './web.js', './web.js': './index.js' }, /Circular browser mapping/],
  ]) {
    writeFiles(dir, { 'node_modules/pkg/package.json': JSON.stringify({ browser }) });
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.match(result.stderr, /pkg\/package\.json/);
  }
});

test('package conditions reach imports, exports and workers in build and dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `import { label } from '#client'; globalThis.result = label;`,
    'package.json': JSON.stringify({ imports: { '#client': { local: 'ui', default: './missing.js' } } }),
    'node_modules/ui/package.json': JSON.stringify({ exports: { source: './src.ts', browser: './missing.js' } }),
    'node_modules/ui/src.ts': `export const label = 'workspace';`,
  });
  const flags = ['--condition', 'local', '--condition=source', '--worker', 'job.js=main.js'];
  const check = out => {
    for (const file of ['bundle.js', 'job.js']) assert.equal(runWithChunkLoader(out, file).ctx.result, 'workspace');
  };
  runBuild(dir, 'main.js', flags);
  check(join(dir, 'dist'));
  const dev = await startDev('main.js', flags);
  check(dev.out);
  for (const bad of [['--condition'], ['--condition='], ['--condition', '--minify']]) {
    const result = runBuild(dir, 'main.js', bad, { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--condition requires a name/);
  }
});

test('package conditions distinguish import and require edges in the same factory, workers and dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `import { label } from 'dual';
      import { label as local } from '#client';
      import { label as redirected } from 'redirect';
      import { label as first } from 'dual/first';
      import { label as custom } from 'dual/custom';
      import { label as mapped } from 'alias';
      globalThis.result = [label, require('dual').label, local, require('#client').label,
        redirected, require('redirect').label, first, custom, mapped, require('alias').label];
      globalThis.lazy = async () => (await import('dual')).label;`,
    'package.json': JSON.stringify({
      imports: { '#client': { require: 'dual', import: '#esm' }, '#esm': 'dual' },
      browser: { redirect: 'dual' },
    }),
    'node_modules/dual/package.json': JSON.stringify({ exports: {
      '.': [{ node: './missing.js' }, { browser: { require: './cjs.cjs', import: './esm.mjs' } }],
      './first': { default: './default.js', import: './missing.js', source: './missing.js' },
      './custom': { source: './src.js', import: './missing.js' },
      './blocked': { require: null, import: './esm.mjs', default: './default.js' },
      './only': { require: './cjs.cjs' },
    } }),
    'node_modules/dual/esm.mjs': `export const label = 'esm';`,
    'node_modules/dual/cjs.cjs': `module.exports = { label: 'cjs' };`,
    'node_modules/dual/default.js': `export const label = 'first';`,
    'node_modules/dual/src.js': `export const label = 'source';`,
    'blocked.js': `import 'dual/blocked'; require('dual/blocked');`,
    'only.js': `require('dual/only'); import 'dual/only';`,
  });
  const flags = ['--condition=source', '--alias', 'alias=dual', '--worker', 'job.js=main.js'];
  const check = async out => {
    for (const file of ['bundle.js', 'job.js']) {
      const { ctx } = runWithChunkLoader(out, file);
      assert.deepEqual(Array.from(ctx.result), ['esm', 'cjs', 'esm', 'cjs', 'esm', 'cjs', 'first', 'source', 'esm', 'cjs']);
      assert.equal(await ctx.lazy(), 'esm');
    }
  };
  for (const mode of [[], ['--minify'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', [...flags, ...mode]);
    await check(join(dir, 'dist'));
  }
  for (const entry of ['blocked.js', 'only.js']) {
    const result = runBuild(dir, entry, [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Cannot resolve export/);
  }
  const dev = await startDev('main.js', flags);
  await check(dev.out);
});

test('changing only the package edge kind cannot reuse an import table on a dev edit', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `import { label } from 'dual'; globalThis.value = label;`,
    'node_modules/dual/package.json': JSON.stringify({ exports: { import: './esm.js', require: './cjs.js' } }),
    'node_modules/dual/esm.js': `export const label = 'esm';`,
    'node_modules/dual/cjs.js': `exports.label = 'cjs';`,
  });
  const dev = await startDev('main.js');
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(runWithChunkLoader(dev.out).ctx.value, 'esm');
  writeFileSync(join(dir, 'main.js'), `globalThis.value = require('dual').label;`);
  const changed = await sse.nextEvent();
  assert.equal(changed.error, null);
  assert.equal(changed.hot, null);
  assert.equal(runWithChunkLoader(dev.out).ctx.value, 'cjs');
});

test('a computed require keeps its original key alongside a conditional re-export', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `import { label, load } from './lib.js';
      globalThis.result = [label, load('en')];`,
    'lib.js': `export { label } from 'dual/locales/en.js';
      export const load = name => require('dual/locales/' + name + '.js').label;`,
    'node_modules/dual/package.json': JSON.stringify({
      exports: { './locales/*': { require: './locales/*', import: './esm/*' } },
    }),
    'node_modules/dual/locales/en.js': `exports.label = 'cjs';`,
    'node_modules/dual/esm/en.js': `export const label = 'esm';`,
  });
  const check = (out, expected) => assert.deepEqual(Array.from(runWithChunkLoader(out).ctx.result), expected);
  runBuild(dir, 'main.js', ['--minify']);
  check(join(dir, 'dist'), ['esm', 'cjs']);
  runBuild(dir, 'main.js', ['--condition=require']);
  check(join(dir, 'dist'), ['cjs', 'cjs']);
  const dev = await startDev('main.js');
  check(dev.out, ['esm', 'cjs']);
});

test('generated JSX loads share the imported runtime and preserve explicit CommonJS calls', t => {
  const { dir } = makeProject(t, {
    'main.jsx': `import { token } from 'react/jsx-runtime';
      globalThis.result = [<span/> === token, require('react/jsx-runtime').tag];`,
    'node_modules/react/package.json': JSON.stringify({
      exports: { './jsx-runtime': { require: './cjs.js', import: './esm.js' } },
    }),
    'node_modules/react/esm.js': 'export const token = {}; export const jsx = () => token;',
    'node_modules/react/cjs.js': `exports.tag = 'cjs';`,
  });
  runBuild(dir, 'main.jsx', ['--minify']);
  assert.deepEqual(Array.from(runWithChunkLoader(join(dir, 'dist')).ctx.result), [true, 'cjs']);
});

test('compact JSX shares lazy lookup code without caching runtime exports', t => {
  const { dir } = makeProject(t, {
    'main.jsx': `const __vJSX = 'user';
      export function render() { return [__vJSX, <a/>, <b/>, <c/>, <d/>, <><e/></>]; }
      globalThis.render = render;`,
    'node_modules/react/jsx-runtime.js': `
      globalThis.attempts = (globalThis.attempts || 0) + 1;
      if (globalThis.attempts === 1) throw Error('retry');
      module.exports = { prefix: 'first:', jsx(type) {
        module.exports = { prefix: 'next:', Fragment: 'fragment', jsx(type) { return this.prefix + type; } };
        return this.prefix + type;
      } };`,
  });
  runBuild(dir, 'main.jsx', ['--minify']);
  const out = join(dir, 'dist');
  const script = readFileSync(join(out, 'bundle.js'), 'utf8');
  assert.equal(script.match(/require\(0\)/g)?.length, 1);
  assert.doesNotMatch(script, /react\/jsx-runtime/);
  const { ctx } = runWithChunkLoader(out);
  assert.equal(ctx.attempts, undefined);
  assert.throws(() => ctx.render(), /retry/);
  assert.deepEqual(Array.from(ctx.render()), ['user', 'first:a', 'next:b', 'next:c', 'next:d', 'next:fragment']);
  assert.equal(ctx.attempts, 2);
});

test('compact JSX keeps a shadowed loader local and can render during a cycle', t => {
  const { dir } = makeProject(t, {
    'main.jsx': `import './early.js';
      export function render() { return [<a/>, <b/>, <c/>]; }
      import { local } from './local.jsx';
      globalThis.local = local(() => ({ jsx: type => 'local:' + type }));`,
    'early.js': `import { render } from './main.jsx'; globalThis.early = render();`,
    'local.jsx': `export function local(require) { return [<a/>, <b/>, <c/>]; }`,
    'node_modules/react/jsx-runtime.js': 'exports.jsx = type => type;',
  });
  runBuild(dir, 'main.jsx', ['--minify']);
  const { ctx } = runWithChunkLoader(join(dir, 'dist'));
  assert.deepEqual(Array.from(ctx.early), ['a', 'b', 'c']);
  assert.deepEqual(Array.from(ctx.local), ['local:a', 'local:b', 'local:c']);
});

test('virtual imports share real file identity and follow dev edits and recovery', async t => {
  const { dir, startDev } = makeProject(t, {
    'src/main.js': `import { token } from 'virtual:app';
      import { token as direct } from '../generated/app';
      globalThis.check = async () => {
        const lazy = await import('virtual:lazy');
        return token === direct && token === lazy.token && lazy.label;
      };`,
    'generated/app.ts': `export const token = {};`,
    'generated/lazy.ts': `export { token } from './app'; export const label = 'initial';`,
  });
  const flags = ['--virtual', 'virtual:app=generated/app.ts', '--virtual=virtual:lazy=generated/lazy.ts'];
  for (const mode of [[], ['--minify']]) {
    runBuild(dir, 'src/main.js', [...flags, ...mode]);
    assert.equal(await runWithChunkLoader(join(dir, 'dist')).ctx.check(), 'initial');
  }
  const dev = await startDev('src/main.js', flags);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  const file = join(dir, 'generated/lazy.ts');
  writeFileSync(file, `export const label = "broken`);
  assert.match((await sse.nextEvent()).error, /unterminated/i);
  writeFileSync(file, `export { token } from './app'; export const label = 'updated';`);
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await runWithChunkLoader(dev.out).ctx.check(), 'updated');
});

test('dev follows external alias files and lazy subpaths through removal and recovery', async t => {
  const { dir, startDev } = makeProject(t, {
    'src/main.js': `import label from 'label';
      globalThis.check = async () => label + (await import('@shared/value')).default;`,
    'src/theme.css': 'body { color: blue; }',
  });
  const { dir: external } = makeProject(t, {
    'label.ts': `export default 'original';`,
    'lib/value.ts': `export default ' value';`,
  });
  const label = join(external, 'label.ts');
  const value = join(external, 'lib/value.ts');
  const dev = await startDev('src/main.js', [
    '--alias', `label=${label}`, `--alias=@shared=${join(external, 'lib')}`, '--css', 'src/theme.css',
  ]);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await runWithChunkLoader(dev.out).ctx.check(), 'original value');
  writeFileSync(label, `export default 'updated';`);
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await runWithChunkLoader(dev.out).ctx.check(), 'updated value');
  rmSync(value);
  assert.match((await sse.nextEvent()).error, /resolve/i);
  writeFileSync(value, `export default ' again';`);
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await runWithChunkLoader(dev.out).ctx.check(), 'updated again');
});

test('virtual mappings reject ambiguous, invalid and missing providers', t => {
  const { dir } = makeProject(t, { 'main.js': `import 'virtual:app';` });
  for (const args of [['--virtual'], ['--virtual=virtual:=x'], ['--virtual=virtual:app='],
    ['--virtual=react=x'], ['--virtual=virtual:app=x', '--virtual=virtual:app=y'],
    ['--virtual=virtual:app=missing.ts']]) {
    const result = runBuild(dir, 'main.js', args, { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--virtual/);
  }
});

test('static-only build emits single bundle.js with no chunk files or loader overhead', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { add } from './math.js';
      globalThis.result = add(20, 22);
    `,
    'math.js': 'export const add = (a, b) => a + b;',
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const files = readdirSync(out);
    assert.deepEqual(files.filter(f => f.endsWith('.js')), ['bundle.js']);
    assert.equal(files.some(f => f.startsWith('chunk-')), false);

    const script = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.doesNotMatch(script, /createElement\(["']script["']\)/);
    assert.doesNotMatch(script, /chunk-/);

    const ctx = {};
    runInNewContext(script, ctx, { timeout: 3000 });
    assert.equal(ctx.result, 42);
  }
});

test('template imports load fixed and bounded targets lazily in build and dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.ts': [
      'globalThis.panel = () => import(`./panel.js`,);',
      'globalThis.locale = (name: string) => import(`./locales/${name}.json`);',
      'globalThis.fallback = () => import("./locales/en.json");',
    ].join('\n'),
    'panel.js': 'export default 42;',
    'locales/en.json': '{"value":"hello"}',
    'locales/fr.json': '{"value":"bonjour"}',
    'locales/nested/no.json': 'not json',
    'locales/other.js': 'throw new Error("not a locale");',
  });
  const check = async (out, entry) => {
    const { ctx, loadedChunks } = runWithChunkLoader(out, entry);
    assert.deepEqual(loadedChunks, []);
    assert.equal((await ctx.panel()).default, 42);
    assert.equal((await ctx.locale('fr')).default.value, 'bonjour');
    assert.equal((await ctx.locale('en')).default, (await ctx.fallback()).default);
    await assert.rejects(ctx.locale('nested/no'), /Unlinked dynamic import/);
    assert.equal(loadedChunks.length, 3);
    assert.equal(readdirSync(out).filter(name => name.startsWith('chunk-') && name.endsWith('.js')).length, 3);
  };
  const { dir: built } = makeProject(t, {});
  runBuild(dir, 'main.ts', ['--outdir', built, '--minify', '--hash']);
  await check(built, JSON.parse(readFileSync(join(built, 'manifest.json'), 'utf8'))['bundle.js']);
  const dev = await startDev('main.ts', ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  await check(dev.out);
  writeFileSync(join(dir, 'locales/es.json'), '{"value":"hola"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal((await runWithChunkLoader(dev.out).ctx.locale('es')).default.value, 'hola');
  rmSync(join(dir, 'locales/fr.json'));
  assert.equal((await sse.nextEvent()).error, null);
  await assert.rejects(runWithChunkLoader(dev.out).ctx.locale('fr'), /Unlinked dynamic import/);
  assert.equal(existsSync(join(dev.out, 'chunk-fr.js')), false);
});

test('bounded directory imports resolve fixed extensionless filenames lazily in build and dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': [
      "globalThis.events = []; const language = 'en';",
      'globalThis.result = import(`./languages/${language}/contribution`);',
      'globalThis.load = name => import(`./languages/${name}/contribution`);',
      'globalThis.publicLoad = (name, languageDir) => import(`./languages/${languageDir ?? name}/monaco.contribution`);',
      'globalThis.affix = name => import(`./languages/pre-${name}-dir/contribution`);',
      'globalThis.fixed = dir => import(`./${dir}/en.json`);',
      'globalThis.filename = name => import(`./files/${name}.json`);',
    ].join('\n'),
    'languages/en/contribution.js': 'globalThis.events.push("en"); export const value = "en";',
    'languages/fr/contribution.ts': 'globalThis.events.push("fr"); export const value: string = "fr";',
    'languages/en/monaco.contribution.js': 'export const value = "monaco-en";',
    'languages/fr/monaco.contribution.mjs': 'export const value = "monaco-fr";',
    'languages/pre-en-dir/contribution.js': 'export const value = "affix-en";',
    'languages/empty/other.js': 'throw new Error("not a match");',
    'languages/en/nested/contribution.js': 'throw new Error("not a bounded match");',
    'locales/en.json': '{"value":"fixed"}',
    'files/one.json': '{"value":"one"}',
    'files/two.json': '{"value":"two"}',
  });
  const check = async (out, entry = 'bundle.js') => {
    const { ctx, loadedChunks } = runWithChunkLoader(out, entry);
    assert.deepEqual(loadedChunks, []);
    assert.deepEqual([...ctx.events], []);
    assert.equal((await ctx.result).value, 'en');
    assert.deepEqual([...ctx.events], ['en']);
    assert.equal(await ctx.load('en'), await ctx.result);
    assert.equal((await ctx.load('fr')).value, 'fr');
    assert.equal((await ctx.publicLoad('en', null)).value, 'monaco-en');
    assert.equal((await ctx.publicLoad('en', 'fr')).value, 'monaco-fr');
    assert.equal((await ctx.publicLoad('missing', 'en')).value, 'monaco-en');
    assert.equal((await ctx.affix('en')).value, 'affix-en');
    assert.equal((await ctx.fixed('locales')).default.value, 'fixed');
    assert.equal((await ctx.filename('one')).default.value, 'one');
    assert.equal((await ctx.filename('two')).default.value, 'two');
    for (const name of ['missing', 'empty', 'en/nested', 'en/../fr', '../outside', '']) {
      await assert.rejects(ctx.load(name), /Unlinked dynamic import/);
    }
    await assert.rejects(ctx.publicLoad('missing', null), /Unlinked dynamic import/);
    await assert.rejects(ctx.publicLoad('en', 'missing'), /Unlinked dynamic import/);
    await assert.rejects(ctx.affix('en/other'), /Unlinked dynamic import/);
    await assert.rejects(ctx.filename('missing'), /Unlinked dynamic import/);
    assert.deepEqual([...ctx.events], ['en', 'fr']);
    assert.equal(loadedChunks.length, 8);
  };
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap'], ['--minify', '--sourcemap', '--hash']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const entry = flags.includes('--hash') ? JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))['bundle.js'] : 'bundle.js';
    await check(out, entry);
    if (flags.includes('--sourcemap')) {
      const map = JSON.parse(readFileSync(join(out, `${entry}.map`), 'utf8'));
      assert.ok(map.sources.some(name => name.endsWith('main.js')));
      assert.ok(map.mappings.length);
      assert.ok(readdirSync(out).some(name => name.startsWith('chunk-') && name.endsWith('.js.map')));
    }
  }
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  await check(dev.out);
  writeFiles(dir, { 'languages/es/contribution.js': 'export const value = "es";' });
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal((await runWithChunkLoader(dev.out).ctx.load('es')).value, 'es');
  rmSync(join(dir, 'languages/fr/contribution.ts'));
  assert.equal((await sse.nextEvent()).error, null);
  await assert.rejects(runWithChunkLoader(dev.out).ctx.load('fr'), /Unlinked dynamic import/);
});

test('bounded directory imports resolve extensionless filenames in package dependencies', async t => {
  const { dir } = makeProject(t, {
    'main.js': [
      "import { load } from '@workbooks/components';",
      'globalThis.load = load;',
    ].join('\n'),
    'node_modules/@workbooks/components/package.json': '{"name":"@workbooks/components","main":"./index.js"}',
    'node_modules/@workbooks/components/index.js': 'export const load = (language, languageDir) => import(`./languages/${languageDir ?? language}/monaco.contribution`);',
    'node_modules/@workbooks/components/languages/en/monaco.contribution.js': 'export const value = "package-en";',
    'node_modules/@workbooks/components/languages/fr/monaco.contribution.ts': 'export const value: string = "package-fr";',
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    const out = join(dir, flags.join('-') || 'default');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const { ctx, loadedChunks } = runWithChunkLoader(out);
    assert.deepEqual(loadedChunks, []);
    assert.equal((await ctx.load('en', null)).value, 'package-en');
    assert.equal((await ctx.load('en', 'fr')).value, 'package-fr');
    await assert.rejects(ctx.load('en', 'missing'), /Unlinked dynamic import/);
    assert.equal(loadedChunks.length, 2);
  }
});

test('bounded directory imports reject ambiguous extensionless targets', t => {
  const { dir } = makeProject(t, {
    'main.js': 'globalThis.load = name => import(`./languages/${name}/monaco.contribution`);',
    'languages/en/monaco.contribution.js': 'export default "js";',
    'languages/en/monaco.contribution.ts': 'export default "ts";',
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    const result = runBuild(dir, 'main.js', flags, { expectSuccess: false });
    assert.match(result.stderr, /Ambiguous import\(\) pattern target/);
    assert.match(result.stderr, /monaco\.contribution\.js/);
    assert.match(result.stderr, /monaco\.contribution\.ts/);
  }
});

test('import.meta.glob loads package-root locales lazily and tracks missing directories in dev', async t => {
  const { dir, startDev } = makeProject(t, {
    'package.json': '{}',
    'locale/wrong.json': 'wrong package',
    'app/package.json': '{}',
    'app/src/main.ts': `import { languages } from './languages'; globalThis.languages = languages;`,
    'app/src/languages.ts': `export const languages = import.meta.glob([
      '/locale/*.json',
      '!/locale/*_old.json',
    ]);`,
  });
  const entry = 'app/src/main.ts';
  const { dir: built } = makeProject(t, {});
  runBuild(dir, entry, ['--outdir', built]);
  assert.deepEqual(Object.keys(runWithChunkLoader(built).ctx.languages), []);
  const dev = await startDev(entry, ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  assert.deepEqual(Object.keys(runWithChunkLoader(dev.out).ctx.languages), []);

  writeFiles(dir, {
    'app/locale/fr.json': '{"value":"bonjour"}',
    'app/locale/es.json': '{"value":"hola"}',
    'app/locale/fr_old.json': 'excluded',
    'app/locale/nested/unused.json': 'not recursive',
    'app/locale/.hidden.json': 'ignored',
  });
  const check = async out => {
    const { ctx, loadedChunks } = runWithChunkLoader(out);
    assert.deepEqual(Object.keys(ctx.languages), ['/locale/es.json', '/locale/fr.json']);
    assert.deepEqual(loadedChunks, []);
    assert.equal((await ctx.languages['/locale/fr.json']()).default.value, 'bonjour');
    assert.equal(loadedChunks.length, 1);
  };
  assert.equal((await sse.nextEvent()).error, null);
  await check(dev.out);
  runBuild(dir, entry, ['--outdir', built, '--minify']);
  await check(built);
  writeFileSync(join(dir, 'app/locale/de.json'), '{}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(typeof runWithChunkLoader(dev.out).ctx.languages['/locale/de.json'], 'function');
  rmSync(join(dir, 'app/locale/es.json'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(runWithChunkLoader(dev.out).ctx.languages['/locale/es.json'], undefined);
  writeFileSync(join(dir, 'app/locale/fr.json'), '{"value":"salut"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal((await runWithChunkLoader(dev.out).ctx.languages['/locale/fr.json']()).default.value, 'salut');
});

test('import.meta.glob uses importer-relative keys and rejects unsupported expressions', async t => {
  const { dir } = makeProject(t, {
    'src/main.js': `const text = "import.meta.glob(pattern)";
      globalThis.empty = import.meta.glob('./missing/*.js');
      globalThis.pages = import /* gap */ .meta.glob('./pages/*.js');`,
    'src/pages/home.js': 'export default 42;',
  });
  runBuild(dir, 'src/main.js');
  const { ctx } = runWithChunkLoader(join(dir, 'dist'));
  assert.deepEqual(Object.keys(ctx.empty), []);
  assert.equal((await ctx.pages['./pages/home.js']()).default, 42);
  for (const args of ['pattern', `['./pages/*.js', other]`, `'./**/*.js'`, `'./pages/*.js', { eager: true }`]) {
    writeFileSync(join(dir, 'src/main.js'), `import.meta.glob(${args});`);
    const result = runBuild(dir, 'src/main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /main\.js: .*import\.meta\.glob/);
  }
});

test('template imports diagnose unbounded and unmatched paths', t => {
  const { dir } = makeProject(t, { 'locales/en.json': '{}' });
  for (const [arg, message] of [
    ['`locales/${name}`', /relative path/],
    ['`./${dir}/${name}.json`', /filename expression/],
    ['`./locales/${name}`', /fixed extension/],
    ['`./locales/${name}.js`', /No files match/],
    ['`./locales/${name}/**/en.json`', /bounded directory/],
    ['`./locales/${name}/../en.json`', /bounded directory/],
    ['`./locales/${name}/`', /bounded directory/],
  ]) {
    writeFileSync(join(dir, 'main.js'), `import(${arg});`);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /main\.js:/);
    assert.match(result.stderr, message);
  }
});

test('keyword keys do not hide imported values in later objects', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { tags } from './tags.js';
      const entries = [
        { tag: tags.first, class: 'one' },
        { tag: tags.second, function: 'two' },
        { tag: tags.third, class: 'three' }
      ];
      globalThis.result = entries.map(item => item.tag).join(',');
    `,
    'tags.js': 'export const tags = { first: 1, second: 2, third: 3 };',
  });
  const { dir: out } = makeProject(t, {});
  for (const flags of [[], ['--minify']]) {
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const context = {};
    runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), context);
    assert.equal(context.result, '1,2,3');
  }
});

test('unbound imported calls keep automatic semicolons and unbraced control flow', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `
      import { record } from './record.js'
      globalThis.log = []
      log.push('first')
      record('second')
      record?.('third')
      if (false)
        record('skipped')
      for (const entry of ['fourth'])
        record(entry)
      log.push(
        record('fifth'))
    `,
    'record.js': `export function record(value) { 'use strict'; log.push(this === undefined && value); return 'last' }`,
  });
  const check = out => {
    const context = {};
    runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), context);
    assert.deepEqual([...context.log], ['first', 'second', 'third', 'fourth', 'fifth', 'last']);
  };
  const { dir: out } = makeProject(t, {});
  for (const flags of [[], ['--minify']]) {
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    check(out);
  }
  const dev = await startDev('main.js');
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  check(dev.out);
});

test('the factory require does not activate optional host loaders in the browser', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `
      let hasNode = false;
      let onServer = false;
      hasNode = typeof process === 'object' && typeof process.versions === 'object' &&
        typeof process.versions.node === 'string';
      onServer = hasNode && !globalWindow && !worker;
      if (onServer) {
        globalThis.read = () => require(['fs'].join());
      } else {
        globalThis.read = () => require('./web.js');
      }
      globalThis.optional = function (url) {
        return"function"==typeof require?Promise.resolve(require(url)):import(/* webpackIgnore: true */ url);
      };
    `,
    'web.js': 'module.exports = "browser";',
  });
  const { dir: out } = makeProject(t, {});
  const check = async dir => {
    const code = readFileSync(join(dir, 'bundle.js'), 'utf8');
    const browser = { globalWindow: true, worker: false };
    runInNewContext(code, browser, { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
    assert.equal(browser.read(), 'browser');
    assert.equal((await browser.optional('data:text/javascript,export default 42')).default, 42);
    const host = { process, globalWindow: false, worker: false, require: name => `host:${name}` };
    runInNewContext(code, host);
    assert.equal(host.read(), 'host:fs');
    assert.equal(await host.optional('module'), 'host:module');
  };
  runBuild(dir, 'main.js', ['--outdir', out, '--minify']);
  await check(out);
  const dev = await startDev('main.js');
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  await check(dev.out);
});

test('AMD dependency arrays preserve host IDs and promise callbacks', async t => {
  const { dir } = makeProject(t, {
    'main.js': `
      const moduleId = 'worker';
      globalThis.result = new Promise((resolve, reject) => {
        require([\`\${moduleId}\`], resolve, reject);
      });
      globalThis.literal = () => new Promise((resolve, reject) => {
        require(['./host-only', 'plugin!resource'], resolve, reject);
      });
    `,
  });
  for (const flags of [[], ['--minify'], ['--sourcemap'], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', flags);
    const calls = [];
    const worker = {};
    const failure = new Error('host unavailable');
    const ctx = { require(ids, resolve, reject) {
      calls.push([...ids]);
      if (ids[0] === 'worker') queueMicrotask(() => resolve(worker));
      else queueMicrotask(() => reject(failure));
    } };
    runInNewContext(readFileSync(join(dir, 'dist/bundle.js'), 'utf8'), ctx);
    assert.equal(await ctx.result, worker);
    await assert.rejects(ctx.literal(), error => error === failure);
    assert.deepEqual(calls, [['worker'], ['./host-only', 'plugin!resource']]);
  }
});

test('AMD fallback delegates to the host without capturing local or CommonJS calls', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      globalThis.load = (esm, id, done, fail) => {
        if (!esm) return require([\`\${id}\`, require('./local')], done, fail);
        return 'native';
      };
      globalThis.local = require => require(['id'], value => value);
    `,
    'local.js': `module.exports = 'bundled';`,
  });
  for (const flags of [[], ['--minify', '--sourcemap']]) {
    runBuild(dir, 'main.js', flags);
    const ctx = {};
    runInNewContext(readFileSync(join(dir, 'dist/bundle.js'), 'utf8'), ctx);
    assert.equal(ctx.load(true), 'native');
    assert.equal(ctx.local(([id], done) => done(id)), 'id');
    ctx.require = ([id, local], done, fail) => id ? done(id, local) : fail('missing');
    assert.equal(ctx.load(false, 'remote', (id, local) => `${id}:${local}`), 'remote:bundled');
    assert.equal(ctx.load(false, '', null, reason => reason), 'missing');
  }
});

test('unproven guards do not suppress dynamic require diagnostics', t => {
  const { dir } = makeProject(t, {});
  for (const statement of [
    `require(['fs'].join());`,
    `require(['fs']);`,
    `require(['fs'],);`,
    `require(['fs'].join(), callback);`,
    `require(name, callback);`,
    `if (typeof process === 'object') { require(name); }`,
    `const node = typeof process.versions.node === 'string' || active; if (node) { require(name); }`,
    `let node = typeof process.versions.node === 'string'; node = true; if (node) { require(name); }`,
    `const node = typeof process.versions.node === 'string'; function f(node) { if (node) { require(name); } }`,
    `function f(process) { if (typeof process.versions.node === 'string') { require(name); } }`,
    `import process from './shim.js'; if (typeof process.versions.node === 'string') { require(name); }`,
    `typeof require === 'function' ? require(name) : null;`,
    `typeof require === 'function' ? require(name) : import(/* webpackIgnore: true */ name); require(other);`,
  ]) {
    writeFileSync(join(dir, 'main.js'), statement);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0, statement);
    assert.match(result.stderr, /require\(\) needs a string literal/, statement);
  }
});

test('bounded require loads only the selected package locale and throws synchronously on a miss', async t => {
  const { dir, startDev } = makeProject(t, {
    'src/main.js': `
      globalThis.load = name => require('@demo/dates/locales/' + name + '.js');
      globalThis.local = name => require('./data/msg-' + name + '.json');
      globalThis.fallback = name => {
        try { return load(name); } catch { return require('@demo/dates/locales/en.js'); }
      };
    `,
    'src/data/msg-fr.json': '{"value":"bonjour"}',
    'src/data/skip.json': 'not json',
    'node_modules/@demo/dates/package.json': '{"name":"@demo/dates"}',
    'node_modules/@demo/dates/locales/en.js': 'module.exports = { id: "en" };',
    'node_modules/@demo/dates/locales/fr.js': 'globalThis.runs = (globalThis.runs || 0) + 1; module.exports = { id: "fr" };',
    'node_modules/@demo/dates/locales/nested/other.js': 'invalid javascript (',
  });
  const check = out => {
    const { ctx } = runWithChunkLoader(out);
    assert.equal(ctx.runs, undefined);
    assert.equal(ctx.fallback('missing').id, 'en');
    assert.throws(() => ctx.load('nested/other'), /Unlinked dependency/);
    assert.equal(ctx.local('fr').value, 'bonjour');
    assert.equal(ctx.load('fr').id, 'fr');
    assert.equal(ctx.fallback('fr'), ctx.load('fr'));
    assert.equal(ctx.runs, 1);
    assert.ok(!readdirSync(out).some(name => name.startsWith('chunk-')));
  };
  const { dir: built } = makeProject(t, {});
  runBuild(dir, 'src/main.js', ['--outdir', built, '--minify']);
  check(built);
  const dev = await startDev('src/main.js');
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  check(dev.out);
  writeFileSync(join(dir, 'src/data/msg-es.json'), '{"value":"hola"}');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(runWithChunkLoader(dev.out).ctx.local('es').value, 'hola');
});

test('bounded require rejects unknown directories, variable extensions and private package paths', t => {
  const { dir } = makeProject(t, {
    'node_modules/dates/package.json': '{"exports":{".":"./index.js"}}',
    'node_modules/dates/locales/en.js': 'module.exports = "en";',
  });
  for (const [arg, message] of [
    ['name', /needs a string literal/],
    ["name + '/en.js'", /needs a string literal/],
    ["'./locales/' + name + ext", /needs a string literal/],
    ["'dates/locales/' + name + '.js'", /Cannot resolve export/],
  ]) {
    writeFileSync(join(dir, 'main.js'), `require(${arg});`);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }
});

test('dynamic import() splits lazy module into chunk-lazy.js and executes cleanly standalone', async t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { base } from './base.js';
      globalThis.loadLazy = () => import('./lazy.js').then(m => ({
        base,
        lazy: m.lazyValue(),
        tag: m.TAG,
      }));
    `,
    'base.js': 'export const base = "ENTRY_BASE_OK";',
    'lazy.js': `
      export const TAG = "LAZY_CHUNK_SENTINEL_V04";
      export function lazyValue() { return 40 + 2; }
    `,
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const jsFiles = readdirSync(out).filter(f => f.endsWith('.js')).sort();
    assert.ok(jsFiles.includes('bundle.js'), `Missing bundle.js in ${JSON.stringify(jsFiles)}`);
    assert.ok(jsFiles.includes('chunk-lazy.js'), `Missing chunk-lazy.js in ${JSON.stringify(jsFiles)}`);

    const bundle = readFileSync(join(out, 'bundle.js'), 'utf8');
    const chunk = readFileSync(join(out, 'chunk-lazy.js'), 'utf8');
    assert.ok(bundle.includes('ENTRY_BASE_OK'));
    assert.ok(!bundle.includes('LAZY_CHUNK_SENTINEL_V04'), 'Lazy module must not be inlined into bundle.js');
    assert.ok(chunk.includes('LAZY_CHUNK_SENTINEL_V04'), 'Lazy module missing from chunk-lazy.js');

    const { ctx, loadedChunks } = runWithChunkLoader(out, 'bundle.js');
    const result = await ctx.loadLazy();
    assert.deepEqual(JSON.parse(JSON.stringify(result)), {
      base: 'ENTRY_BASE_OK',
      lazy: 42,
      tag: 'LAZY_CHUNK_SENTINEL_V04',
    });
    assert.ok(loadedChunks.includes('chunk-lazy.js'), `Expected chunk-lazy.js to load, got ${loadedChunks}`);
  }

  const envOut = join(dir, 'env-i-out');
  const envRes = spawnSync('/usr/bin/env', ['-i', 'PATH=', cli, 'build', join(dir, 'main.js'), '--outdir', envOut], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (envRes.error) throw envRes.error;
  assert.equal(envRes.status, 0, envRes.stderr || envRes.stdout);
  const { ctx } = runWithChunkLoader(envOut, 'bundle.js');
  assert.equal((await ctx.loadLazy()).lazy, 42);
});

test('shared dependency across async chunks is deduplicated into a single chunk with shared state', async t => {
  const { dir } = makeProject(t, {
    'main.js': `
      globalThis.loadBoth = async () => {
        const [a, b] = await Promise.all([import('./a.js'), import('./b.js')]);
        return {
          aTag: a.tag,
          bTag: b.tag,
          aToken: a.token,
          bToken: b.token,
          sameSingleton: a.state === b.state,
          firstCount: a.bump(),
          secondCount: b.bump(),
        };
      };
    `,
    'a.js': `
      import { SHARED_TOKEN, sharedState, bumpShared } from './shared.js';
      export const tag = 'CHUNK_A_SENTINEL';
      export const token = SHARED_TOKEN;
      export const state = sharedState;
      export const bump = bumpShared;
    `,
    'b.js': `
      import { SHARED_TOKEN, sharedState, bumpShared } from './shared.js';
      export const tag = 'CHUNK_B_SENTINEL';
      export const token = SHARED_TOKEN;
      export const state = sharedState;
      export const bump = bumpShared;
    `,
    'shared.js': `
      export const SHARED_TOKEN = 'SHARED_CHUNK_UNIQUE_SENTINEL_V04';
      export const sharedState = { count: 0 };
      export function bumpShared() {
        sharedState.count += 1;
        return sharedState.count;
      }
    `,
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'main.js', ['--outdir', out, ...flags]);
    const jsFiles = readdirSync(out).filter(f => f.endsWith('.js')).sort();
    assert.ok(jsFiles.includes('bundle.js'));
    assert.ok(jsFiles.includes('chunk-a.js'), `Missing chunk-a.js in ${JSON.stringify(jsFiles)}`);
    assert.ok(jsFiles.includes('chunk-b.js'), `Missing chunk-b.js in ${JSON.stringify(jsFiles)}`);

    let sharedOccurrences = 0;
    const filesWithShared = [];
    for (const file of jsFiles) {
      const code = readFileSync(join(out, file), 'utf8');
      const count = countOccurrences(code, 'SHARED_CHUNK_UNIQUE_SENTINEL_V04');
      if (count > 0) {
        sharedOccurrences += count;
        filesWithShared.push(file);
      }
    }
    assert.equal(
      sharedOccurrences,
      1,
      `Expected shared sentinel exactly once across ${JSON.stringify(jsFiles)}, found ${sharedOccurrences} in ${JSON.stringify(filesWithShared)}`,
    );

    const bundle = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.ok(!bundle.includes('CHUNK_A_SENTINEL'));
    assert.ok(!bundle.includes('CHUNK_B_SENTINEL'));

    const { ctx } = runWithChunkLoader(out, 'bundle.js');
    const result = await ctx.loadBoth();
    assert.deepEqual(JSON.parse(JSON.stringify(result)), {
      aTag: 'CHUNK_A_SENTINEL',
      bTag: 'CHUNK_B_SENTINEL',
      aToken: 'SHARED_CHUNK_UNIQUE_SENTINEL_V04',
      bToken: 'SHARED_CHUNK_UNIQUE_SENTINEL_V04',
      sameSingleton: true,
      firstCount: 1,
      secondCount: 2,
    });
  }
});

test('--hash with dynamic chunks emits hashed filenames, manifest.json and cleans stale chunk files', async t => {
  const { dir } = makeProject(t, {
    'main.js': `
      globalThis.loadBoth = async () => {
        const [a, b] = await Promise.all([import('./a.js'), import('./b.js')]);
        return [a.value, b.value, a.shared, b.shared];
      };
    `,
    'a.js': "import { shared } from './shared.js'; export const value = 'HASH_A_V1'; export { shared };",
    'b.js': "import { shared } from './shared.js'; export const value = 'HASH_B_V1'; export { shared };",
    'shared.js': "export const shared = 'HASH_SHARED_V1';",
  });

  const out = join(dir, 'out');
  runBuild(dir, 'main.js', ['--outdir', out, '--hash']);

  const manifest1 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.match(manifest1['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  assert.match(manifest1['chunk-a.js'], /^chunk-a\.[0-9a-f]{8}\.js$/);
  assert.match(manifest1['chunk-b.js'], /^chunk-b\.[0-9a-f]{8}\.js$/);
  assert.equal(existsSync(join(out, 'bundle.js')), false);
  assert.equal(existsSync(join(out, 'chunk-a.js')), false);
  assert.equal(existsSync(join(out, 'chunk-b.js')), false);

  const emittedJs1 = readdirSync(out).filter(f => f.endsWith('.js')).sort();
  const mappedJs1 = Object.entries(manifest1)
    .filter(([logical]) => logical.endsWith('.js'))
    .map(([logical, hashed]) => {
      if (logical.startsWith('chunk-')) {
        const stem = logical.slice(0, -3);
        assert.match(hashed, new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[0-9a-f]{8}\\.js$`));
      }
      assert.equal(existsSync(join(out, hashed)), true, `Missing mapped file ${hashed}`);
      return hashed;
    })
    .sort();
  assert.deepEqual(emittedJs1, mappedJs1);

  const html1 = readFileSync(join(out, 'index.html'), 'utf8');
  assert.ok(html1.includes(`./${manifest1['bundle.js']}`));

  const { ctx } = runWithChunkLoader(out, manifest1['bundle.js']);
  assert.deepEqual(Array.from(await ctx.loadBoth()), ['HASH_A_V1', 'HASH_B_V1', 'HASH_SHARED_V1', 'HASH_SHARED_V1']);

  writeFileSync(join(out, 'keep.txt'), 'preserve-user-file');
  writeFiles(dir, {
    'a.js': "import { shared } from './shared.js'; export const value = 'HASH_A_V2'; export { shared };",
  });
  runBuild(dir, 'main.js', ['--outdir', out, '--hash']);

  const manifest2 = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.notEqual(manifest2['chunk-a.js'], manifest1['chunk-a.js']);
  assert.equal(existsSync(join(out, manifest1['chunk-a.js'])), false, 'Stale hashed chunk-a should be deleted');
  if (manifest2['bundle.js'] !== manifest1['bundle.js']) {
    assert.equal(existsSync(join(out, manifest1['bundle.js'])), false, 'Stale hashed bundle should be deleted');
  }
  assert.equal(existsSync(join(out, manifest2['chunk-a.js'])), true);
  assert.equal(existsSync(join(out, manifest2['bundle.js'])), true);
  assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), 'preserve-user-file');

  const { ctx: ctx2 } = runWithChunkLoader(out, manifest2['bundle.js']);
  assert.deepEqual(Array.from(await ctx2.loadBoth()), ['HASH_A_V2', 'HASH_B_V1', 'HASH_SHARED_V1', 'HASH_SHARED_V1']);
});

test('--define replaces constant expressions without mangling strings, comments, keys, member RHS or locals', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      // Comment mentioning __VERSION__, FEATURE_X and process.env.NODE_ENV
      const literalVersion = "__VERSION__";
      const literalFeature = 'FEATURE_X';
      const objKeys = { FEATURE_X: 1, __VERSION__: 'key-ver' };
      const memberHolder = { __VERSION__: 'rhs-ver', FEATURE_X: 'rhs-feat' };
      function shadowTest(FEATURE_X) {
        const __VERSION__ = 'local-ver';
        return [FEATURE_X, __VERSION__];
      }
      if (process.env.NODE_ENV === 'development') {
        require('./never-needed-in-prod.cjs');
      }
      globalThis.result = {
        version: __VERSION__,
        feature: FEATURE_X,
        nodeEnv: process.env.NODE_ENV,
        literalVersion,
        literalFeature,
        keys: Object.keys(objKeys).sort(),
        objKeys,
        memberRhs: [memberHolder.__VERSION__, memberHolder.FEATURE_X],
        shadow: shadowTest('param-val'),
      };
    `,
  });

  const defineArgs = [
    '--define', '__VERSION__="0.4.0"',
    '--define', 'FEATURE_X=true',
    '--define', 'process.env.NODE_ENV="production"',
  ];

  for (const extra of [[], ['--minify']]) {
    const out = join(dir, extra.length ? 'prod' : 'dev');
    runBuild(dir, 'main.js', ['--outdir', out, ...defineArgs, ...extra]);
    const script = readFileSync(join(out, 'bundle.js'), 'utf8');
    assert.ok(!script.includes('never-needed-in-prod.cjs'));

    const ctx = {};
    runInNewContext(script, ctx, { timeout: 3000 });
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), {
      version: '0.4.0',
      feature: true,
      nodeEnv: 'production',
      literalVersion: '__VERSION__',
      literalFeature: 'FEATURE_X',
      keys: ['FEATURE_X', '__VERSION__'],
      objKeys: { FEATURE_X: 1, __VERSION__: 'key-ver' },
      memberRhs: ['rhs-ver', 'rhs-feat'],
      shadow: ['param-val', 'local-ver'],
    });
  }

  const badCases = [
    ['--define'],
    ['--define', 'MISSING_EQUALS'],
    ['--define', '=true'],
    ['--define', 'EMPTY_VALUE='],
  ];
  for (const bad of badCases) {
    const res = runBuild(dir, 'main.js', ['--outdir', join(dir, 'bad'), ...bad], { expectSuccess: false });
    assert.notEqual(res.status, 0, `Expected failure for ${JSON.stringify(bad)}`);
    assert.ok((res.stderr || res.stdout).trim().length > 0, `Expected error message for ${JSON.stringify(bad)}`);
  }
});

test('flow dev accepts and applies --define flags', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': 'globalThis.result = { version: __VERSION__, flag: FEATURE_X };',
  });

  const dev = await startDev('main.js', [
    '--define', '__VERSION__="0.4.0"',
    '--define', 'FEATURE_X=true',
  ]);
  const script = await (await fetch(dev.url + 'bundle.js')).text();
  const ctx = {};
  runInNewContext(script, ctx, { timeout: 3000 });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), {
    version: '0.4.0',
    flag: true,
  });
});

test('tsconfig.json paths (@/*) and baseUrl support JSONC comments and fall back to node_modules', t => {
  const { dir } = makeProject(t, {
    'tsconfig.json': `{
      // Single-line JSONC comment
      "compilerOptions": {
        "baseUrl": ".", /* block comment */
        "paths": {
          "@/*": ["./src/*"]
        }
      }
    }`,
    'src/main.ts': `
      import { greet } from '@/utils/greet';
      import { fromBase } from 'src/base-helper';
      import { pkgLabel } from 'real-pkg';
      globalThis.result = [greet('flow'), fromBase(), pkgLabel];
    `,
    'src/utils/greet.ts': 'export const greet = (name: string): string => `hello:${name}`;',
    'src/base-helper.ts': 'export const fromBase = (): string => "BASE_URL_OK";',
    'node_modules/real-pkg/package.json': JSON.stringify({ name: 'real-pkg', main: './index.js' }),
    'node_modules/real-pkg/index.js': 'export const pkgLabel = "NODE_MODULES_FALLBACK_OK";',
  });

  for (const flags of [[], ['--minify']]) {
    const out = join(dir, flags.length ? 'prod' : 'dev');
    runBuild(dir, 'src/main.ts', ['--outdir', out, ...flags]);
    const ctx = {};
    runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), ctx, { timeout: 3000 });
    assert.deepEqual(Array.from(ctx.result), ['hello:flow', 'BASE_URL_OK', 'NODE_MODULES_FALLBACK_OK']);
  }
});

test('package.json wildcard subpath exports honor conditions, precedence and reject traversal/unexported paths', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { alpha } from 'wild-pkg/alpha';
      import { nested } from 'wild-pkg/nested/beta';
      import { feature } from 'wild-pkg/features/toggle';
      import { pro } from 'wild-pkg/features/pro/extra';
      import { exact } from 'wild-pkg/features/special';
      globalThis.result = [alpha, nested, feature, pro, exact];
    `,
    'node_modules/wild-pkg/package.json': JSON.stringify({
      name: 'wild-pkg',
      exports: {
        '.': './dist/index.js',
        './*': './dist/*.js',
        './features/*': {
          browser: './esm/*.js',
          default: './cjs/*.js',
        },
        './features/pro/*': './pro/*.js',
        './features/special': './special/exact.js',
      },
    }),
    'node_modules/wild-pkg/dist/index.js': 'export const root = true;',
    'node_modules/wild-pkg/dist/alpha.js': 'export const alpha = "WILD_ALPHA";',
    'node_modules/wild-pkg/dist/nested/beta.js': 'export const nested = "WILD_NESTED";',
    'node_modules/wild-pkg/esm/toggle.js': 'export const feature = "BROWSER_COND";',
    'node_modules/wild-pkg/cjs/toggle.js': 'export const feature = "DEFAULT_COND";',
    'node_modules/wild-pkg/pro/extra.js': 'export const pro = "LONGEST_PREFIX";',
    'node_modules/wild-pkg/special/exact.js': 'export const exact = "EXACT_MATCH";',
    'node_modules/secret.js': 'export const secret = "ESCAPED";',
    'node_modules/restricted-pkg/package.json': JSON.stringify({
      name: 'restricted-pkg',
      exports: { './public/*': './pub/*.js' },
    }),
    'node_modules/restricted-pkg/pub/ok.js': 'export const ok = true;',
    'node_modules/restricted-pkg/priv/hidden.js': 'export const hidden = true;',
    'traversal.js': "import { secret } from 'wild-pkg/../secret'; globalThis.s = secret;",
    'unexported.js': "import { hidden } from 'restricted-pkg/priv/hidden'; globalThis.h = hidden;",
  });

  const out = join(dir, 'out');
  runBuild(dir, 'main.js', ['--outdir', out]);
  const ctx = {};
  runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), ctx, { timeout: 3000 });
  assert.deepEqual(Array.from(ctx.result), [
    'WILD_ALPHA',
    'WILD_NESTED',
    'BROWSER_COND',
    'LONGEST_PREFIX',
    'EXACT_MATCH',
  ]);

  const travRes = runBuild(dir, 'traversal.js', ['--outdir', join(dir, 'trav')], { expectSuccess: false });
  assert.notEqual(travRes.status, 0, 'Expected traversal subpath export to be rejected');

  const unexpRes = runBuild(dir, 'unexported.js', ['--outdir', join(dir, 'unexp')], { expectSuccess: false });
  assert.notEqual(unexpRes.status, 0, 'Expected unexported subpath to be rejected');
});

test('package.json sideEffects glob arrays shake unmatched pure modules while keeping CSS and matching files', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { used } from 'glob-pkg';
      globalThis.result = [used(), !!globalThis.polyfillRan, !!globalThis.pureUnusedRan];
    `,
    'node_modules/glob-pkg/package.json': JSON.stringify({
      name: 'glob-pkg',
      main: './index.js',
      sideEffects: ['*.css', './src/polyfill.js'],
    }),
    'node_modules/glob-pkg/index.js': `
      import './src/theme.css';
      import './src/polyfill.js';
      export { used } from './src/used.js';
      export { unusedPure } from './src/pure-unused.js';
    `,
    'node_modules/glob-pkg/src/theme.css': '.glob-theme { color: #0a0a0a; }',
    'node_modules/glob-pkg/src/polyfill.js': 'globalThis.polyfillRan = true;',
    'node_modules/glob-pkg/src/used.js': 'export function used() { return "GLOB_USED_OK"; }',
    'node_modules/glob-pkg/src/pure-unused.js': `
      globalThis.pureUnusedRan = true;
      export function unusedPure() { return "GLOB_PURE_UNUSED_SENTINEL"; }
    `,
  });

  const out = join(dir, 'prod');
  runBuild(dir, 'main.js', ['--outdir', out, '--minify']);
  const js = readFileSync(join(out, 'bundle.js'), 'utf8');
  assert.ok(js.includes('GLOB_USED_OK'));
  assert.ok(!js.includes('GLOB_PURE_UNUSED_SENTINEL'), 'Expected unmatched pure module to be tree-shaken');

  const css = readFileSync(join(out, 'bundle.css'), 'utf8');
  assert.match(css, /glob-theme/);

  const ctx = {};
  runInNewContext(js, ctx, { timeout: 3000 });
  assert.deepEqual(Array.from(ctx.result), ['GLOB_USED_OK', true, false]);
});

test('column-granular Source Map v3 decodes 4- and 5-field VLQ segments and original names under --minify', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import { calculateDiscountedTotal } from './pricing.js';
      import { formatReceiptLabel } from './format.js';
      const finalComputedAmount = calculateDiscountedTotal(120, 3, 0.25);
      globalThis.result = formatReceiptLabel('SMAP_COL_MARKER', finalComputedAmount);
    `,
    'pricing.js': `
      export function calculateDiscountedTotal(originalUnitPrice, itemQuantity, appliedDiscountRate) {
        const grossSubtotalAmount = originalUnitPrice * itemQuantity;
        const discountDeductionValue = grossSubtotalAmount * appliedDiscountRate;
        return grossSubtotalAmount - discountDeductionValue;
      }
    `,
    'format.js': `
      export function formatReceiptLabel(receiptPrefixTag, numericTotalAmount) {
        return receiptPrefixTag + ':' + String(numericTotalAmount);
      }
    `,
  });

  const devOut = join(dir, 'dev');
  runBuild(dir, 'main.js', ['--outdir', devOut, '--sourcemap']);
  const devJs = readFileSync(join(devOut, 'bundle.js'), 'utf8');
  const devMap = JSON.parse(readFileSync(join(devOut, 'bundle.js.map'), 'utf8'));
  const devDecoded = decodeSourceMapV3(devMap);

  const devColsByLine = new Map();
  for (const m of devDecoded) {
    if (!devColsByLine.has(m.genLine)) devColsByLine.set(m.genLine, new Set());
    devColsByLine.get(m.genLine).add(m.genCol);
  }
  const maxDevColsOnLine = Math.max(...[...devColsByLine.values()].map(s => s.size));
  assert.ok(
    maxDevColsOnLine >= 3,
    `Expected multiple distinct genCol mappings on the same line (dev), got max ${maxDevColsOnLine}`,
  );

  const pricingIdx = devMap.sources.findIndex(s => basename(s) === 'pricing.js');
  assert.notEqual(pricingIdx, -1);
  const pricingOrigLines = devMap.sourcesContent[pricingIdx].split('\n');
  const devGenLines = devJs.split('\n');
  const tokenHits = devDecoded.filter(m => {
    if (m.srcIdx !== pricingIdx) return false;
    const origSlice = (pricingOrigLines[m.origLine] || '').slice(m.origCol);
    const genSlice = (devGenLines[m.genLine] || '').slice(m.genCol);
    const tok = origSlice.match(/^[A-Za-z_$][A-Za-z0-9_$]*/)?.[0];
    return Boolean(tok && genSlice.startsWith(tok));
  });
  assert.ok(tokenHits.length >= 2, 'Expected decoded (origLine, origCol) to align with original tokens in pricing.js');

  const devCtx = {};
  runInNewContext(devJs, devCtx, { timeout: 3000 });
  assert.equal(devCtx.result, 'SMAP_COL_MARKER:270');

  const prodOut = join(dir, 'prod');
  runBuild(dir, 'main.js', ['--outdir', prodOut, '--minify', '--sourcemap']);
  const prodJs = readFileSync(join(prodOut, 'bundle.js'), 'utf8');
  const prodMap = JSON.parse(readFileSync(join(prodOut, 'bundle.js.map'), 'utf8'));
  const prodDecoded = decodeSourceMapV3(prodMap);

  const prodCodeLines = prodJs.split('\n').filter(l => l.trim().length > 0 && !l.startsWith('//# sourceMappingURL='));
  assert.ok(prodCodeLines.length <= 3, `Expected compact minified output, got ${prodCodeLines.length} lines`);

  const prodColsByLine = new Map();
  for (const m of prodDecoded) {
    if (!prodColsByLine.has(m.genLine)) prodColsByLine.set(m.genLine, new Set());
    prodColsByLine.get(m.genLine).add(m.genCol);
  }
  const maxProdColsOnLine = Math.max(...[...prodColsByLine.values()].map(s => s.size));
  assert.ok(
    maxProdColsOnLine >= 8,
    `Expected column-granular mappings on minified output (not just col 0), got max ${maxProdColsOnLine} distinct genCols`,
  );

  const candidateOrigNames = new Set([
    'calculateDiscountedTotal',
    'originalUnitPrice',
    'itemQuantity',
    'appliedDiscountRate',
    'grossSubtotalAmount',
    'discountDeductionValue',
    'formatReceiptLabel',
    'receiptPrefixTag',
    'numericTotalAmount',
    'finalComputedAmount',
  ]);
  const fiveFieldMatches = prodDecoded.filter(m => {
    if (m.fieldCount !== 5 || !candidateOrigNames.has(m.name)) return false;
    const origLineText = prodMap.sourcesContent[m.srcIdx].split('\n')[m.origLine] || '';
    return origLineText.slice(m.origCol).startsWith(m.name);
  });
  assert.ok(
    prodMap.names.some(n => candidateOrigNames.has(n)),
    `Expected minified sourcemap names to include original identifiers, got ${JSON.stringify(prodMap.names)}`,
  );
  assert.ok(
    fiveFieldMatches.length >= 1,
    'Expected 5-field VLQ segment referencing original identifier name at matching (origLine, origCol)',
  );

  const prodCtx = {};
  runInNewContext(prodJs, prodCtx, { timeout: 3000 });
  assert.equal(prodCtx.result, 'SMAP_COL_MARKER:270');
});

test('a trailing CR and the wrapper LF count as one line in build and cached dev maps', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': "module.exports = require('./other.js');\r",
    'other.js': 'module.exports = globalThis.hello;',
  });
  runBuild(dir, 'main.js', ['--sourcemap']);
  const dev = await startDev('main.js', ['--sourcemap']);
  for (const out of [join(dir, 'dist'), dev.out]) {
    const read = name => readFileSync(join(out, name), 'utf8');
    const map = JSON.parse(read('bundle.js.map'));
    const lines = read('bundle.js').split(/\r\n|[\r\n\u2028\u2029]/);
    const other = decodeSourceMapV3(map).find(m => map.sources[m.srcIdx].endsWith('other.js'));
    assert.match(lines[other.genLine], /globalThis\.hello/);
  }
});

test('minified maps distinguish parameters and locals across function scopes', t => {
  const source = [
    'module.exports = [compute, f, g];',
    'function compute(firstVal, secondVal) {',
    '  const totalSum = firstVal + secondVal;',
    '  return totalSum;',
    '}',
    'function f(alpha) { return alpha; }',
    'function g(beta) { return beta; }',
  ];
  const { dir } = makeProject(t, { 'main.js': source.join('\n') });
  runBuild(dir, 'main.js', ['--minify', '--sourcemap']);
  const read = name => readFileSync(join(dir, 'dist', name), 'utf8');
  const lines = read('bundle.js').split('\n');
  const mappings = decodeSourceMapV3(JSON.parse(read('bundle.js.map')));
  for (const name of ['firstVal', 'secondVal', 'totalSum', 'alpha', 'beta']) {
    const uses = mappings.filter(m => m.name === name);
    assert.equal(uses.length, 2, name);
    const generated = uses.map(({ origLine, origCol, genLine, genCol }) => {
      assert.equal(source[origLine].slice(origCol, origCol + name.length), name);
      return lines[genLine].slice(genCol).match(/^[\w$]+/)[0];
    });
    assert.equal(generated[0], generated[1], name);
  }
});

test('minified source maps count UTF-16 columns and JavaScript line breaks', t => {
  const source = `module.exports = 1;\rglobalThis.a = '🚀'; function longName(anotherName) { return anotherName + 1; }\u2028globalThis.b = longName(1);`;
  const { dir } = makeProject(t, { 'main.js': source });
  runBuild(dir, 'main.js', ['--minify', '--sourcemap']);
  const read = name => readFileSync(join(dir, 'dist', name), 'utf8');
  const lines = read('bundle.js').split(/\r\n|[\r\n\u2028\u2029]/);
  const mappings = decodeSourceMapV3(JSON.parse(read('bundle.js.map')));
  const param = mappings.find(m => m.name === 'anotherName');
  assert.equal(param.origLine, 1);
  assert.equal(param.origCol, source.split('\r')[1].indexOf('anotherName'));
  assert.equal(lines[param.genLine][param.genCol - 1], '(');
  assert.ok(mappings.some(m => m.name === 'longName' && m.origLine === 2));
});

test('CSS Modules export deterministic class names and map scoped and imported rules', async t => {
  const files = {
    'main.js': `
      import './plain.css';
      import styles, { card } from './a/ui.module.css';
      globalThis.styles = styles;
      globalThis.card = card;
      globalThis.load = () => import('./lazy.js');
    `,
    'lazy.js': `import other from './b/ui.module.css'; export const card = other.card;`,
    'plain.css': '@import "./a/ui.module.css"; .card { color: black; }',
    'a/ui.module.css': `@import "https://example.org/font.css";\r\n@import "base.css" layer(ui) screen;\r\n` +
      `:global(.app) .card { content: "🐈  a"; background: url(../icon.svg?v=2#id); color: red; }\r\n` +
      `.foo\\:bar { padding: 0; }`,
    'a/base.css': '/* omit this */\n  .base { margin: 10px; }',
    'b/ui.module.css': '.card { color: blue; }',
    'icon.svg': '<svg/>',
  };
  let names;
  for (const minify of [false, true]) {
    const { dir } = makeProject(t, files);
    const out = join(dir, 'dist');
    const flags = ['--hash', '--sourcemap', ...(minify ? ['--minify'] : [])];
    runBuild(dir, 'main.js', flags);
    const read = name => readFileSync(join(out, name), 'utf8');
    const manifest = JSON.parse(read('manifest.json'));
    const { ctx } = runWithChunkLoader(out, manifest['bundle.js']);
    const lazy = await ctx.load();
    assert.deepEqual(Object.keys(ctx.styles).sort(), ['card', 'foo:bar']);
    assert.equal(ctx.card, ctx.styles.card);
    assert.notEqual(ctx.card, 'card');
    assert.notEqual(ctx.card, lazy.card);
    names ??= [ctx.card, lazy.card];
    assert.deepEqual([ctx.card, lazy.card], names);
    const name = manifest['bundle.css'];
    assert.equal(manifest['bundle.css.map'], `${name}.map`);
    const css = read(name);
    assert.ok(css.endsWith(`/*# sourceMappingURL=${name}.map */\n`));
    assert.ok(css.startsWith('@import "https://example.org/font.css";'));
    assert.equal(css.split(`.app .${ctx.card}`).length, 2);
    assert.ok(css.includes(`.${lazy.card}`));
    assert.match(css, /\.card\s*\{\s*color:\s*black/);
    assert.ok(css.includes('./assets/0-icon.svg?v=2#id'));
    assert.equal(read('assets/0-icon.svg'), '<svg/>');
    if (minify) {
      assert.doesNotMatch(css, /omit this/);
      assert.ok(css.includes(`.${ctx.card}{content:"🐈  a";background:`));
    }
    const map = JSON.parse(read(`${name}.map`));
    assert.equal(map.file, name);
    const decoded = decodeSourceMapV3(map);
    const check = (token, path, original = token) => {
      const at = css.indexOf(token);
      assert.notEqual(at, -1, token);
      const lines = css.slice(0, at).split('\n');
      const m = decoded.find(x => x.genLine === lines.length - 1 && x.genCol === lines.at(-1).length);
      assert.ok(m, `Missing mapping for ${token}`);
      assert.ok(map.sources[m.srcIdx].endsWith(path));
      assert.equal(map.sourcesContent[m.srcIdx], files[path]);
      assert.ok(files[path].split('\n')[m.origLine].slice(m.origCol).startsWith(original), token);
    };
    check('@import', 'a/ui.module.css');
    check('margin', 'a/base.css');
    check(ctx.card, 'a/ui.module.css', 'card');
    check('background', 'a/ui.module.css');
    check('url(', 'a/ui.module.css');
    check('color', 'a/ui.module.css');
    check('blue', 'b/ui.module.css');
    writeFileSync(join(dir, 'b/ui.module.css'), '.card { color: green; }');
    runBuild(dir, 'main.js', flags);
    assert.equal(existsSync(join(out, `${name}.map`)), false);
  }
});

test('Sass imports require a compiler instead of copying raw source', t => {
  const { dir } = makeProject(t, {
    'main.js': `import './style.scss';`,
    'style.scss': '.rule { color: red; }',
  });
  const result = runBuild(dir, 'main.js', [], {
    expectSuccess: false, env: { ...standaloneEnv, FLOW_SASS: join(dir, 'missing-sass') },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /style\.scss: cannot run Dart Sass .*missing-sass.*FLOW_SASS/);
  assert.equal(existsSync(join(dir, 'dist/assets/0-style.scss')), false);
});

test('Dart Sass compiles modules, partial-relative assets, and workspace edits', {
  skip: !process.env.FLOW_SASS && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, async t => {
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: resolve(process.env.FLOW_SASS) };
  const partial = `@use 'sass:math'; @mixin icon { background: url('./icon.svg?v=1#id'); width: math.div(12px, 2); }`;
  const { dir, startDev } = makeProject(t, {
    'app/main.js': `import styles from './theme.module.scss'; import '../shared/base.sass'; globalThis.card = styles.card;`,
    'app/theme.module.scss': `@use '../shared/ui kit' as ui; .card { &:hover { @include ui.icon; } }`,
    'shared/ui kit/_index.scss': `@forward 'icons';`,
    'shared/ui kit/_icons.scss': partial,
    'shared/ui kit/icon.svg': 'first icon',
    'shared/base.sass': `@use 'settings'\nbody\n  height: settings.$size * 2\n`,
    'shared/_settings.scss': '$size: 9px;',
  });
  runBuild(dir, 'app/main.js', ['--minify', '--sourcemap'], { env });
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  const { card } = runWithChunkLoader(join(dir, 'dist')).ctx;
  assert.ok(card && css.includes(`.${card}:hover{`), css);
  assert.match(css, /width:6px/);
  assert.match(css, /body\{height:18px\}/);
  assert.ok(css.includes('url("./assets/0-icon.svg?v=1#id")'));
  assert.equal(readFileSync(join(dir, 'dist/assets/0-icon.svg'), 'utf8'), 'first icon');
  const map = JSON.parse(readFileSync(join(dir, 'dist/bundle.css.map')));
  const origin = decodeSourceMapV3(map).find(m => m.genLine === 0 && m.genCol === css.indexOf('background'));
  assert.ok(origin);
  assert.ok(map.sources[origin.srcIdx].endsWith('/ui kit/_icons.scss'));
  assert.equal(map.sourcesContent[origin.srcIdx], partial);
  assert.equal(origin.origCol, partial.indexOf('background'));

  const dev = await startDev('app/main.js', [], env);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  writeFileSync(join(dir, 'app/main.js'),
    `import styles from './theme.module.scss'; import '../shared/base.sass'; globalThis.card = styles.card + '-edited';`);
  const script = await sse.nextEvent();
  assert.equal(script.error, null);
  assert.notEqual(script.hot, null);
  assert.equal(runWithChunkLoader(dev.out).ctx.card, `${card}-edited`);
  writeFileSync(join(dir, 'shared/_settings.scss'), '$size: 10px;');
  const update = await sse.nextEvent();
  assert.equal(update.error, null);
  assert.equal(update.cssOnly, true);
  assert.match(await (await fetch(dev.url + 'bundle.css')).text(), /height: 20px/);
  writeFileSync(join(dir, 'shared/ui kit/icon.svg'), 'second icon');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await (await fetch(dev.url + 'assets/0-icon.svg')).text(), 'second icon');
  writeFileSync(join(dir, 'shared/_settings.scss'), '$size: ;');
  assert.match((await sse.nextEvent()).error, /_settings\.scss/);
  writeFileSync(join(dir, 'shared/_settings.scss'), '$size: 11px;');
  assert.equal((await sse.nextEvent()).error, null);
  assert.match(await (await fetch(dev.url + 'bundle.css')).text(), /height: 22px/);
});

test('Sass searches package index files and subpaths nearest first and tracks packaged fonts', {
  skip: !process.env.FLOW_SASS && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, async t => {
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: resolve(process.env.FLOW_SASS) };
  const { dir, startDev } = makeProject(t, {
    'app/main.js': `import './src/fonts.scss';`,
    'app/src/fonts.scss': `@use '@fonts/body'; @use '@fonts/title/italic.css' as *;`,
    'app/node_modules/@fonts/body/index.css': `@font-face { font-family: Body; src: url(./files/body.woff2); }`,
    'app/node_modules/@fonts/body/files/body.woff2': 'nearby font',
    'node_modules/@fonts/body/index.css': `.wrong { color: red; }`,
    'node_modules/@fonts/title/italic.css': `@font-face { font-family: Title; src: url(./files/italic.woff); }`,
    'node_modules/@fonts/title/files/italic.woff': 'workspace font',
  });
  runBuild(dir, 'app/main.js', ['--minify'], { env });
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.doesNotMatch(css, /\.wrong/);
  assert.equal(countOccurrences(css, '@font-face'), 2);
  const fonts = [...css.matchAll(/url\("([^"]+)"\)/g)].map(([, url]) => readFileSync(join(dir, 'dist', url), 'utf8'));
  assert.deepEqual(fonts, ['nearby font', 'workspace font']);

  const dev = await startDev('app/main.js', [], env);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  writeFileSync(join(dir, 'app/node_modules/@fonts/body/files/body.woff2'), 'updated font');
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await (await fetch(dev.url + 'assets/0-body.woff2')).text(), 'updated font');
});

test('Sass supports legacy tilde packages without rewriting literals or losing asset origins', {
  skip: !process.env.FLOW_SASS && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: resolve(process.env.FLOW_SASS) };
  const { dir } = makeProject(t, {
    'main.js': `import './styles/main.scss';`,
    'styles/main.scss': `@import '~plain/dist/base.css'; @import 'parts/local'; @import '~widgets/dist/buttons';`,
    'styles/parts/_local.scss': `.local { content: "~widgets/dist/buttons"; background: url('../images/arrow.svg?flag#id'); }`,
    'images/arrow.svg': 'entry-relative image',
    'node_modules/widgets/dist/buttons.css': `.button { background: url('button.svg'); }`,
    'node_modules/widgets/dist/button.svg': 'package image',
    'styles/button.svg': 'wrong image',
    'node_modules/plain/dist/base.css': '.base { color: blue; }',
  }, 'flow sass legacy-');
  runBuild(dir, 'main.js', ['--minify', '--sourcemap'], { env });
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.ok(css.includes('.base{color:blue}'));
  assert.ok(css.includes('.local{content:"~widgets/dist/buttons"'));
  assert.match(css, /\.button\{background:url\(/);
  const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map(([, url]) => url);
  assert.match(urls[0], /arrow\.svg\?flag#id$/);
  assert.deepEqual(urls.map(url => readFileSync(join(dir, 'dist', url.split('?')[0]), 'utf8')),
    ['entry-relative image', 'package image']);
  const map = JSON.parse(readFileSync(join(dir, 'dist/bundle.css.map')));
  assert.ok(map.sources.some(s => s.endsWith('/node_modules/widgets/dist/buttons.css')));
  writeFileSync(join(dir, 'styles/main.scss'), `@import '~widgets/dist/missing';`);
  const missing = runBuild(dir, 'main.js', [], { env, expectSuccess: false });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Can't find stylesheet to import/);
  assert.match(missing.stderr, /~widgets\/dist\/missing/);
});

test('CSS Modules reject unsupported composition and scope forms', t => {
  const { dir } = makeProject(t, { 'main.js': `import './a.module.css';` });
  for (const style of ['.a { composes: b; }', ':global .a {}', ':export { token: red; }']) {
    writeFileSync(join(dir, 'a.module.css'), style);
    const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /a\.module\.css: (CSS Modules|use non-nested|ICSS)/);
  }
});

test('dev hot-swaps CSS Modules but relinks a lazy chunk when class exports change', async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `globalThis.load = () => import('./lazy.js');`,
    'lazy.js': `import styles from './ui.module.css'; import icon from './js/icon.svg'; export { styles, icon };`,
    'ui.module.css': '.card { color: red; } .badge {}',
    'js/icon.svg': 'JS icon',
    'css/icon.svg': 'CSS icon',
  });
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  const load = async () => (await runWithChunkLoader(dev.out).ctx.load()).styles;
  const initial = await load();
  const timestamps = () => ['bundle.js', 'chunk-lazy.js'].map(file =>
    statSync(join(dev.out, file), { bigint: true }).mtimeNs);
  const before = timestamps();
  const edit = async (css, cssOnly) => {
    writeFileSync(join(dir, 'ui.module.css'), css);
    const event = await sse.nextEvent();
    assert.equal(event.error, null);
    assert.equal(event.cssOnly, cssOnly);
    const map = await (await fetch(dev.url + 'bundle.css.map')).json();
    assert.deepEqual(map.sourcesContent, [css]);
  };
  await edit('.badge { background:url(css/icon.svg) } .card { color: blue; }', true);
  assert.deepEqual(timestamps(), before);
  const css = await (await fetch(dev.url + 'bundle.css')).text();
  assert.ok(css.includes(`.${initial.card} { color: blue; }`));
  const jsIcon = (await runWithChunkLoader(dev.out).ctx.load()).icon;
  assert.equal(readFileSync(join(dev.out, jsIcon), 'utf8'), 'JS icon');
  assert.equal(readFileSync(join(dev.out, css.match(/url\("([^"]+)"\)/)[1]), 'utf8'), 'CSS icon');
  await edit('.card { color: blue; } .label {}', false);
  const updated = await load();
  assert.equal(updated.card, initial.card);
  assert.equal(updated.badge, undefined);
  assert.ok(updated.label);
  assert.ok((await (await fetch(dev.url + 'bundle.css')).text()).includes(`.${updated.label}`));
});

test('CSS Modules render in Chrome and preserve page state only for style-only edits', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 30_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const { dir, startDev } = makeProject(t, {
    'main.js': `
      import './base.css';
      import styles from './ui.module.css';
      const root = document.getElementById('root');
      root.className = 'app';
      root.innerHTML = '<div id="target"></div><div class="card" id="plain"></div>';
      document.getElementById('target').className = styles.next || styles.card;
    `,
    'base.css': '.card { color: black; }',
    'ui.module.css': ':global(.app) .card { color: red; width: calc(100px - 7px); }',
  });
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const color = value => page.waitForFunction(expected =>
    getComputedStyle(document.querySelector('#target')).color === expected, value);
  runBuild(dir, 'main.js', ['--minify', '--hash', '--sourcemap']);
  await page.goto(pathToFileURL(join(dir, 'dist/index.html')).href);
  await color('rgb(255, 0, 0)');
  assert.equal(await page.locator('#target').evaluate(el => getComputedStyle(el).width), '93px');
  assert.equal(await page.locator('#plain').evaluate(el => getComputedStyle(el).color), 'rgb(0, 0, 0)');
  const dev = await startDev('main.js', ['--sourcemap']);
  await page.goto(dev.url);
  await color('rgb(255, 0, 0)');
  await page.locator('#target').evaluate(el => { el.textContent = 'retained'; });
  writeFileSync(join(dir, 'ui.module.css'), '.card { color: blue; }');
  await color('rgb(0, 0, 255)');
  assert.equal(await page.locator('#target').textContent(), 'retained');
  writeFileSync(join(dir, 'ui.module.css'), '.next { color: green; }');
  await color('rgb(0, 128, 0)');
  assert.equal(await page.locator('#target').textContent(), '');
});

test('dev splits nested imports, shares state and updates only changed chunks and maps', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'main.ts': `
      import { load } from './router';
      import { state } from './eager';
      globalThis.load = load;
      globalThis.state = state;
    `,
    'router.ts': `export const load = () => Promise.all([import('./a'), import('./b'), import('./a'), import('./eager')]);`,
    'eager.ts': `export const state: object = {};`,
    'a.ts': `
      import { singleton } from './common';
      import './lazy.css';
      export const token = singleton;
      export const nested = () => import('./nested');
    `,
    'b.ts': `import { singleton } from './common'; export const token = singleton;`,
    'common.ts': `export const singleton = { label: LABEL };`,
    'nested.ts': `export const answer: number = 41;`,
    'lazy.css': 'body { color: red; }',
  });
  const dev = await startDev('main.ts', ['--sourcemap', '--define', 'LABEL="lazy sentinel"']);
  const sse = dev.events();
  assert.equal((await sse.nextEvent()).error, null);
  const served = async name => {
    const res = await fetch(dev.url + name);
    assert.equal(res.status, 200, name);
    return res.text();
  };
  const initial = await served('bundle.js');
  assert.doesNotMatch(initial, /lazy sentinel|answer: number/);
  assert.match(await served('chunk-shared.js'), /lazy sentinel/);
  const { ctx, loadedChunks } = runWithChunkLoader(dev.out);
  assert.deepEqual(loadedChunks, []);
  const [a, b, again, eager] = await ctx.load();
  assert.equal(a, again);
  assert.equal(a.token, b.token);
  assert.equal(a.token.label, 'lazy sentinel');
  assert.equal(eager.state, ctx.state);
  assert.deepEqual([...loadedChunks].sort(), ['chunk-a.js', 'chunk-b.js', 'chunk-shared.js']);
  assert.equal((await a.nested()).answer, 41);
  for (const file of ['bundle.js', ...loadedChunks]) {
    assert.ok((await served(file)).endsWith(`//# sourceMappingURL=${file}.map\n`));
    const map = JSON.parse(await served(`${file}.map`));
    assert.equal(map.file, file);
    assert.ok(decodeSourceMapV3(map).some(m => m.genCol > 0));
    if (file === 'bundle.js') assert.ok(!map.sources.some(name => name.endsWith('nested.ts')));
  }
  const times = () => ['bundle.js', 'bundle.js.map', 'chunk-a.js', 'chunk-b.js', 'chunk-shared.js', 'chunk-shared.js.map']
    .map(name => statSync(join(dev.out, name), { bigint: true }).mtimeNs);
  const before = times();
  writeFileSync(join(dir, 'nested.ts'), 'export const answer: number = 42;');
  const next = await sse.nextEvent();
  assert.equal(next.error, null);
  assert.equal(next.cssOnly, false);
  assert.deepEqual(times(), before);
  const [edited] = await runWithChunkLoader(dev.out).ctx.load();
  assert.equal((await edited.nested()).answer, 42);
  assert.deepEqual(JSON.parse(await served('chunk-nested.js.map')).sourcesContent, ['export const answer: number = 42;']);
  writeFileSync(join(dir, 'lazy.css'), 'body { color: blue; }');
  assert.equal((await sse.nextEvent()).cssOnly, true);
  assert.match(await served('bundle.css'), /blue/);
  assert.deepEqual(times(), before);
  const typeEdit = 'export const state: unknown = {};';
  writeFileSync(join(dir, 'eager.ts'), typeEdit);
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal(await served('bundle.js'), initial);
  assert.ok(JSON.parse(await served('bundle.js.map')).sourcesContent.includes(typeEdit));
});

test('dev rebases cached mappings after lazy imports reorder and tsconfig paths change', { timeout: 30_000 }, async t => {
  const config = file => JSON.stringify({ compilerOptions: { paths: { '@lazy': [file] } } });
  const { dir, startDev } = makeProject(t, {
    'main.js': `globalThis.load = () => import('@lazy');`,
    'tsconfig.json': config('./lazy.ts'),
    'lazy.ts': `import './first'; import './second';`,
    'first.ts': 'globalThis.firstMarker = 1;',
    'second.ts': '\nglobalThis.secondMarker = 2;',
    'other.ts': 'export const other = true;',
  });
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  const { dir: built } = makeProject(t, {});
  const checkOrder = async order => {
    assert.equal((await sse.nextEvent()).error, null);
    runBuild(dir, 'main.js', ['--outdir', built, '--sourcemap']);
    const js = (await (await fetch(dev.url + 'chunk-lazy.js')).text()).split('\n');
    const map = await (await fetch(dev.url + 'chunk-lazy.js.map')).json();
    assert.deepEqual(map, JSON.parse(readFileSync(join(built, 'chunk-lazy.js.map'), 'utf8')));
    assert.deepEqual(await (await fetch(dev.url + 'bundle.js.map')).json(),
      JSON.parse(readFileSync(join(built, 'bundle.js.map'), 'utf8')));
    assert.deepEqual(map.sources.map(s => basename(s)), ['lazy.ts', ...order]);
    const mappings = decodeSourceMapV3(map);
    for (const name of ['firstMarker', 'secondMarker']) {
      const line = js.findIndex(text => text.includes(name));
      const pos = mappings.find(m => m.genLine === line && m.genCol === js[line].indexOf(name));
      assert.ok(pos, name);
      assert.equal(basename(map.sources[pos.srcIdx]), name.replace('Marker', '.ts'));
      assert.ok(map.sourcesContent[pos.srcIdx].split('\n')[pos.origLine].slice(pos.origCol).startsWith(name));
    }
  };
  await checkOrder(['first.ts', 'second.ts']);
  writeFileSync(join(dir, 'lazy.ts'), `import './second';\nimport './first';\n`);
  await checkOrder(['second.ts', 'first.ts']);
  writeFileSync(join(dir, 'tsconfig.json'), config('./other.ts'));
  assert.equal((await sse.nextEvent()).error, null);
  assert.equal((await runWithChunkLoader(dev.out).ctx.load()).other, true);
  assert.equal((await fetch(dev.url + 'chunk-lazy.js.map')).status, 404);
});

test('dev recovers missing dynamic targets and removes only its own stale chunks', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'main.js': `globalThis.load = () => import('./missing');`,
    'out/chunk-user.js': 'unrelated',
  });
  const dev = await startDev('main.js', ['--sourcemap']);
  const sse = dev.events();
  assert.match((await sse.nextEvent()).error, /missing/);
  assert.equal((await fetch(dev.url)).status, 500);
  const edit = async (name, source) => {
    writeFileSync(join(dir, name), source);
    const ev = await sse.nextEvent();
    assert.equal(ev.error, null);
    assert.equal(ev.cssOnly, false);
  };
  await edit('missing.ts', 'export const label = "recovered";');
  assert.equal((await runWithChunkLoader(dev.out).ctx.load()).label, 'recovered');
  rmSync(join(dir, 'missing.ts'));
  assert.match((await sse.nextEvent()).error, /missing/);
  await edit('missing.js', 'export const label = "new file";');
  assert.equal((await runWithChunkLoader(dev.out).ctx.load()).label, 'new file');
  await edit('main.js', `import { label } from './missing'; globalThis.label = label;`);
  const js = await (await fetch(dev.url + 'bundle.js')).text();
  assert.doesNotMatch(js, /__veinChunks|__veinImport/);
  assert.match(js, /new file/);
  for (const file of ['chunk-missing.js', 'chunk-missing.js.map']) {
    assert.equal((await fetch(dev.url + file)).status, 404);
  }
  assert.equal(await (await fetch(dev.url + 'chunk-user.js')).text(), 'unrelated');
  await edit('main.js', `globalThis.load = () => import('./missing');`);
  assert.equal((await runWithChunkLoader(dev.out).ctx.load()).label, 'new file');
});

test('OS-event SSE dev watch delivers low-latency updates for in-place, atomic rename and CSS edits', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'main.tsx': `
      import './style.css';
      import { label } from './part.tsx';
      globalThis.view = <main>{label()}</main>;
    `,
    'part.tsx': 'export function label() { return <span>WATCH_V0</span>; }',
    'style.css': 'body { color: #111111; }',
    'node_modules/react/package.json': JSON.stringify({
      name: 'react',
      exports: { './jsx-runtime': './jsx-runtime.js' },
    }),
    'node_modules/react/jsx-runtime.js': `
      export const Fragment = Symbol('Fragment');
      export function jsx(type, props) { return { type, props }; }
      export const jsxs = jsx;
    `,
  });

  const dev = await startDev('main.tsx');
  const sse = dev.events();

  const initial = await sse.nextEvent();
  assert.equal(initial.error, null);
  let prevVersion = initial.version;

  const partPath = join(dir, 'part.tsx');
  const cssPath = join(dir, 'style.css');
  const jsPath = join(dev.out, 'bundle.js');

  const inPlaceMs = [];
  for (let i = 1; i <= 6; i++) {
    await delay(80);
    const marker = `WATCH_INPLACE_${i}`;
    const start = process.hrtime.bigint();
    writeFileSync(partPath, `export function label() { return <span>${marker}</span>; }`);
    const ev = await sse.nextEvent();
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.notEqual(ev.version, prevVersion);
    assert.equal(ev.error, null);
    assert.equal(ev.cssOnly, false);
    assert.equal(typeof ev.rebuildMs, 'number');
    prevVersion = ev.version;
    inPlaceMs.push(elapsedMs);
    const served = await (await fetch(dev.url + 'bundle.js')).text();
    assert.ok(served.includes(marker), `Expected ${marker} in served bundle.js`);
  }

  const renameMs = [];
  for (let i = 1; i <= 4; i++) {
    await delay(80);
    const marker = `WATCH_RENAME_${i}`;
    const tmpFile = join(dir, `.part.tsx.tmp-${i}`);
    writeFileSync(tmpFile, `export function label() { return <span>${marker}</span>; }`);
    await delay(40);
    const start = process.hrtime.bigint();
    renameSync(tmpFile, partPath);
    const ev = await sse.nextEvent();
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.notEqual(ev.version, prevVersion);
    assert.equal(ev.error, null);
    assert.equal(ev.cssOnly, false);
    assert.equal(typeof ev.rebuildMs, 'number');
    prevVersion = ev.version;
    renameMs.push(elapsedMs);
    const served = await (await fetch(dev.url + 'bundle.js')).text();
    assert.ok(served.includes(marker), `Expected ${marker} in served bundle.js`);
  }

  const jsBeforeCss = readFileSync(jsPath, 'utf8');
  const jsMtimeBeforeCss = statSync(jsPath).mtimeMs;
  const cssMs = [];
  for (let i = 1; i <= 4; i++) {
    await delay(80);
    const color = `#11223${i}`;
    const start = process.hrtime.bigint();
    writeFileSync(cssPath, `body { color: ${color}; }`);
    const ev = await sse.nextEvent();
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    assert.notEqual(ev.version, prevVersion);
    assert.equal(ev.error, null);
    assert.equal(ev.cssOnly, true);
    assert.equal(typeof ev.rebuildMs, 'number');
    prevVersion = ev.version;
    cssMs.push(elapsedMs);
    const cssServed = await (await fetch(dev.url + 'bundle.css')).text();
    assert.ok(cssServed.includes(color));
  }
  assert.equal(readFileSync(jsPath, 'utf8'), jsBeforeCss, 'CSS-only edits must not alter bundle.js');
  assert.equal(statSync(jsPath).mtimeMs, jsMtimeBeforeCss, 'CSS-only edits must not rewrite bundle.js');

  const inPlaceStats = calcStats(inPlaceMs);
  const renameStats = calcStats(renameMs);
  const cssStats = calcStats(cssMs);
  t.diagnostic(
    `SSE latency ms — in-place TSX: med=${inPlaceStats.median.toFixed(2)} p95=${inPlaceStats.p95.toFixed(2)} | ` +
    `atomic rename: med=${renameStats.median.toFixed(2)} p95=${renameStats.p95.toFixed(2)} | ` +
    `CSS hot-swap: med=${cssStats.median.toFixed(2)} p95=${cssStats.p95.toFixed(2)}`,
  );

  assert.ok(inPlaceStats.p95 < 50, `Expected in-place TSX SSE p95 < 50ms, got ${inPlaceStats.p95.toFixed(2)}ms`);
  assert.ok(renameStats.p95 < 50, `Expected atomic rename SSE p95 < 50ms, got ${renameStats.p95.toFixed(2)}ms`);
  assert.ok(cssStats.p95 < 50, `Expected CSS SSE p95 < 50ms, got ${cssStats.p95.toFixed(2)}ms`);
});
