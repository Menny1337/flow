import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

test('global externals resolve without installation and support longest prefixes', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import host from '@fixture/host'; import { value } from '@fixture/host/sub'; globalThis.result = [host.value, value];`,
  });
  runBuild(dir, 'main.ts', ['--external', '@fixture/host=global:Host', '--external', '@fixture/host/sub=global:Host.Child']);
  const context = { Host: { value: 10, Child: { value: 20 } } };
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), context);
  assert.deepEqual(Array.from(context.result), [10, 20]);
});

test('bracketed global externals preserve literal keys and host object identity', t => {
  const { dir } = makeProject(t, {
    'main.js': `import host from 'host'; globalThis.result = host.value; globalThis.host = host;`,
  });
  for (const flags of [[], ['--minify']]) {
    const out = flags.length ? 'min' : 'dev';
    runBuild(dir, 'main.js', ['--external', 'host=global:__flow_host["@scope/host"]', '--outdir', out, ...flags]);
    const host = { value: 42 };
    const context = { __flow_host: { '@scope/host': host } };
    runInNewContext(readFileSync(join(dir, out, 'bundle.js'), 'utf8'), context);
    assert.equal(context.result, 42);
    assert.equal(context.host, host);
    assert.throws(() => runInNewContext(readFileSync(join(dir, out, 'bundle.js'), 'utf8'),
      { __flow_host: {} }), /External module 'host' is unavailable/);
  }
});

test('global paths support single quotes, escaped quotes, literal dots and dotted suffixes', t => {
  const { dir } = makeProject(t, {
    'main.js': `
      import single from 'single'; import escaped from 'escaped'; import mixed from 'mixed';
      import prefix from 'host/sub'; import scoped from 'host/@scope/pkg/leaf'; import colon from 'colon';
      import bare from '@scope/pkg';
      globalThis.result = [single.value, escaped.value, mixed.value, prefix.value, scoped.value, colon.value, bare.value];
    `,
  });
  for (const flags of [[], ['--minify']]) {
    const out = flags.length ? 'min' : 'dev';
    runBuild(dir, 'main.js', [
      '--external', "single=global:Host['host-package']",
      '--external', String.raw`escaped=global:Host["say\"hi"]`,
      '--external', 'mixed=global:Host["a.b"].Child',
      '--external', 'host=global:Host["@scope/host"]',
      '--external', 'colon=Host["a:b"]',
      '--external', '@scope/pkg=global:@scope/pkg',
      '--outdir', out, ...flags,
    ]);
    const context = { Host: {
      'host-package': { value: 1 }, 'say"hi': { value: 2 }, 'a.b': { Child: { value: 3 } },
      '@scope/host': { sub: { value: 4 }, '@scope/pkg': { leaf: { value: 5 } } }, 'a:b': { value: 6 },
    }, '@scope/pkg': { value: 7 } };
    runInNewContext(readFileSync(join(dir, out, 'bundle.js'), 'utf8'), context);
    assert.deepEqual(Array.from(context.result), [1, 2, 3, 4, 5, 6, 7]);
  }
});

test('CommonJS and UMD externals use host require or global fallback', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import path from '@fixture/host'; globalThis.result = path.basename('/a/b');`,
  });
  runBuild(dir, 'main.ts', ['--external', '@fixture/host=commonjs:node:path']);
  const context = { require: createRequire(join(dir, 'fixture.cjs')) };
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), context);
  assert.equal(context.result, 'b');
  runBuild(dir, 'main.ts', ['--external', '@fixture/host=umd:Host.Path|node:path']);
  const fallback = { Host: { Path: { basename: value => value.split('/').at(-1) } } };
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), fallback);
  assert.equal(fallback.result, 'b');
});

test('UMD bracketed globals keep the CommonJS ID separate and prefer host require', t => {
  const { dir } = makeProject(t, {
    'main.js': `import host from 'host'; import sub from 'host/sub'; globalThis.result = [host.value, sub.value];`,
  });
  for (const flags of [[], ['--minify']]) {
    const out = flags.length ? 'min' : 'dev';
    runBuild(dir, 'main.js', ['--external', 'host=umd:__flow_host["@scope/host"]|@scope/host', '--outdir', out, ...flags]);
    const code = readFileSync(join(dir, out, 'bundle.js'), 'utf8');
    const fallback = { __flow_host: { '@scope/host': { value: 42, sub: { value: 43 } } } };
    runInNewContext(code, fallback);
    assert.deepEqual(Array.from(fallback.result), [42, 43]);
    const calls = [];
    const host = { __flow_host: { '@scope/host': { value: 1, sub: { value: 2 } } }, require(id) {
      calls.push(id);
      return id === '@scope/host' ? { value: 99 } : { value: 100 };
    } };
    runInNewContext(code, host);
    assert.deepEqual(Array.from(host.result), [99, 100]);
    assert.deepEqual(calls, ['@scope/host', '@scope/host/sub']);
  }
});

test('UMD delimiters inside quoted keys are not CommonJS separators', t => {
  const { dir } = makeProject(t, {
    'main.js': `import host from 'host'; globalThis.result = host.value;`,
  });
  for (const flags of [[], ['--minify']]) {
    const out = flags.length ? 'min' : 'dev';
    runBuild(dir, 'main.js', ['--external', "host=umd:Host['a|b']|@scope/host", '--outdir', out, ...flags]);
    const context = { Host: { 'a|b': { value: 42 } } };
    runInNewContext(readFileSync(join(dir, out, 'bundle.js'), 'utf8'), context);
    assert.equal(context.result, 42);
  }
});

test('invalid external global paths fail clearly at build time', t => {
  const { dir } = makeProject(t, {
    'main.js': `import host from 'host'; globalThis.result = host.value;`,
  });
  for (const path of ['Host..Child', 'Host.', 'Host[key]', 'Host["unterminated]', String.raw`Host["bad\q"]`]) {
    const result = runBuild(dir, 'main.js', ['--external', `host=global:${path}`], { expectSuccess: false });
    assert.match(result.stderr, /Invalid --external global path/);
  }
  const umd = runBuild(dir, 'main.js', ['--external', 'host=umd:Host[key]|@scope/host'], { expectSuccess: false });
  assert.match(umd.stderr, /Invalid --external global path/);
  const quote = runBuild(dir, 'main.js', ['--external', 'host=umd:Host["unterminated|@scope/host'], { expectSuccess: false });
  assert.match(quote.stderr, /Invalid --external global path/);
  const separator = runBuild(dir, 'main.js', ['--external', 'host=umd:Host["a|b"]'], { expectSuccess: false });
  assert.match(separator.stderr, /umd: requires GLOBAL\|MODULE/);
});

test('browser externals are dynamic imports and preserve native namespace/default exports', async t => {
  const { dir } = makeProject(t, {
    'main.ts': `globalThis.result = import('@fixture/host');`,
  });
  const failure = runBuild(dir, 'main.ts', ['--external', '@fixture/host=module:data:text/javascript,export default 7'], { expectSuccess: true });
  assert.equal(failure.status, 0);
  const req = createRequire(join(dir, 'fixture.cjs'));
  req('./dist/bundle.js');
  assert.equal((await globalThis.result).default, 7);
  delete globalThis.result;
  runBuild(dir, 'main.ts', ['--external', '@fixture/host=module:data:text/javascript,export default 8', '--minify', '--outdir', 'min']);
  req('./min/bundle.js');
  assert.equal((await globalThis.result).default, 8);
  delete globalThis.result;
});

test('native externals do not unwrap local CommonJS promise exports', async t => {
  const { dir } = makeProject(t, {
    'main.js': `module.exports = [import('./lazy'), import('remote')];`,
    'lazy.js': `module.exports = Promise.resolve(42);`,
  });
  const req = createRequire(join(dir, 'fixture.cjs'));
  for (const flags of [[], ['--minify']]) {
    const out = flags.length ? 'min' : 'dev';
    runBuild(dir, 'main.js', ['--library=cjs', '--external', 'remote=module:data:text/javascript,export default 7',
      '--outdir', out, ...flags]);
    const [local, remote] = await Promise.all(req(`./${out}/main.js`));
    assert.ok(local.default instanceof Promise);
    assert.equal(await local.default, 42);
    assert.equal(remote.default, 7);
  }
});

test('default builds do not read host require or add it to factory arguments', t => {
  const { dir } = makeProject(t, {
    'main.js': `globalThis.hasExternal = '__veinExternal' in require;`,
  });
  runBuild(dir, 'main.js');
  let lookups = 0;
  const context = { get require() { lookups++; return undefined; } };
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), context);
  assert.equal(lookups, 0);
  assert.equal(context.hasExternal, false);
});

test('async browser externals reject static imports with a clear diagnostic', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import host from '@fixture/host'; globalThis.result = host;`,
  });
  const result = runBuild(dir, 'main.ts', ['--external', '@fixture/host=module:https://example.test/host.js'],
    { expectSuccess: false });
  assert.match(result.stderr, /asynchronous; use import\(\)/);
});

test('public paths apply to emitted assets, styles and generated worker URLs', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import './style.css'; import icon from './icon.svg'; import job from './job.ts?worker&url'; globalThis.result = [icon, job];`,
    'style.css': `.icon { background: url('./icon.svg') }`,
    'icon.svg': '<svg></svg>',
    'job.ts': `self.postMessage(1);`,
  });
  runBuild(dir, 'main.ts', ['--public-path', '/cdn', '--outdir', 'out']);
  const out = join(dir, 'out');
  assert.match(readFileSync(join(out, 'bundle.css'), 'utf8'), /url\("\/cdn\/assets\/0-icon\.svg"\)/);
  const context = {
    URL,
    document: { currentScript: { src: 'https://host.test/app/bundle.js' } },
  };
  runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), context);
  assert.equal(context.result[0], '/cdn/assets/0-icon.svg');
  assert.match(context.result[1], /^https:\/\/host\.test\/cdn\/worker-[0-9a-f]+\.js$/);
  assert.ok(existsSync(join(out, context.result[1].split('/').at(-1))));
});

test('public paths apply to lazy chunks without changing default chunk loading', async t => {
  const { dir } = makeProject(t, {
    'main.ts': `globalThis.load = () => import('./lazy');`,
    'lazy.ts': `export const value = 42;`,
  });
  runBuild(dir, 'main.ts', ['--publicPath', '/cdn/', '--outdir', 'out']);
  const out = join(dir, 'out');
  const context = {
    URL,
    document: {
      currentScript: { src: 'https://host.test/app/bundle.js' },
      createElement: () => ({}),
      head: { appendChild(script) {
        assert.equal(script.src, 'https://host.test/cdn/chunk-lazy.js');
        runInNewContext(readFileSync(join(out, 'chunk-lazy.js'), 'utf8'), context);
        script.onload();
      } },
    },
  };
  runInNewContext(readFileSync(join(out, 'bundle.js'), 'utf8'), context);
  assert.equal((await context.load()).value, 42);
  runBuild(dir, 'main.ts', ['--public-path', '/cdn/', '--outdir', 'hashed', '--hash']);
  const hashed = join(dir, 'hashed');
  const manifest = JSON.parse(readFileSync(join(hashed, 'manifest.json'), 'utf8'));
  assert.match(manifest['chunk-lazy.js'], /^chunk-lazy\.[0-9a-f]{8}\.js$/);
  assert.ok(existsSync(join(hashed, manifest['chunk-lazy.js'])));
});

test('dev resolves host externals and serves configured asset paths', async t => {
  const project = makeProject(t, {
    'main.ts': `import host from '@fixture/host'; import './style.css'; globalThis.result = host.value;`,
    'style.css': `.icon { background: url('./icon.svg') }`,
    'icon.svg': '<svg></svg>',
  });
  const dev = await project.startDev('main.ts', ['--external', '@fixture/host=global:Host["host-package"]', '--public-path', '/cdn/']);
  const context = { Host: { 'host-package': { value: 42 } } };
  runInNewContext(await (await dev.get('bundle.js')).text(), context);
  assert.equal(context.result, 42);
  assert.match(await (await dev.get('bundle.css')).text(), /\/cdn\/assets\/0-icon\.svg/);
});
