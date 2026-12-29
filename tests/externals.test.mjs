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
  const dev = await project.startDev('main.ts', ['--external', '@fixture/host=global:Host', '--public-path', '/cdn/']);
  const context = { Host: { value: 42 } };
  runInNewContext(await (await dev.get('bundle.js')).text(), context);
  assert.equal(context.result, 42);
  assert.match(await (await dev.get('bundle.css')).text(), /\/cdn\/assets\/0-icon\.svg/);
});
