import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

function config(compilerOptions) {
  return JSON.stringify({ compilerOptions });
}

function bundle(dir, output = 'dist') {
  const context = {};
  runInNewContext(readFileSync(join(dir, output, 'bundle.js'), 'utf8'), context);
  return context;
}

test('a class-free data module does not require its unrelated test config to resolve', t => {
  const { dir } = makeProject(t, {
    'main.ts': `import { value } from './data/value'; globalThis.result = value;`,
    'data/tsconfig.json': JSON.stringify({ extends: '../missing-test-config.json' }),
    'data/value.ts': `export const value: number = { classification: 42 }.classification;`,
  });
  runBuild(dir, 'main.ts', ['--minify']);
  assert.equal(bundle(dir).result, 42);
  writeFileSync(join(dir, 'data/value.ts'), `export class Model { field = 42; } export const value = new Model().field;`);
  const result = runBuild(dir, 'main.ts', ['--minify'], { expectSuccess: false });
  assert.match(result.stderr, /Cannot resolve tsconfig extends/);
});

test('class field mode follows inherited targets and explicit overrides per TypeScript file', t => {
  const source = `
    class Base { constructor(public value: number) {} }
    class Model extends Base { optional?: number; answer = this.value; }
    class Snapshot {
      seen = this.input?.value ?? 'native';
      constructor(private input: { value: string }) {}
    }
    export const model = new Model(42);
    model.seen = new Snapshot({ value: 'assigned' }).seen;
  `;
  const { dir } = makeProject(t, {
    'base.json': config({ target: 'es2020' }),
    'legacy/tsconfig.json': JSON.stringify({ extends: '../base.json' }),
    'legacy/model.ts': source,
    'modern/tsconfig.json': JSON.stringify({ extends: '../base.json', compilerOptions: { target: 'ES2022' } }),
    'modern/model.ts': source,
    'defined/tsconfig.json': JSON.stringify({ extends: '../base.json', compilerOptions: { useDefineForClassFields: true } }),
    'defined/model.ts': source,
    'assigned/tsconfig.json': config({ target: 'ESNext', useDefineForClassFields: false }),
    'assigned/model.ts': source,
    'main.ts': `
      import { model as legacy } from './legacy/model';
      import { model as modern } from './modern/model';
      import { model as defined } from './defined/model';
      import { model as assigned } from './assigned/model';
      globalThis.result = [legacy, modern, defined, assigned];
    `,
  });
  runBuild(dir, 'main.ts', ['--minify']);
  const models = Array.from(bundle(dir).result);
  assert.deepEqual(models.map(model => Object.hasOwn(model, 'optional')), [false, true, true, false]);
  assert.deepEqual(models.map(model => model.seen), ['assigned', 'native', 'native', 'assigned']);
  assert.deepEqual(models.map(model => model.answer), [42, 42, 42, 42]);
});

test('dev retransforms unchanged TypeScript when inherited field mode changes', { timeout: 30_000 }, async t => {
  const { startDev } = makeProject(t, {
    'app/main.ts': `class Model { optional?: number; } globalThis.result = Object.hasOwn(new Model(), 'optional');`,
    'app/tsconfig.json': JSON.stringify({ extends: '../base.json' }),
    'base.json': config({ useDefineForClassFields: true }),
  });
  const dev = await startDev('app/main.ts');
  const sse = dev.events();
  for (const define of [true, false]) {
    if (!define) await dev.edit('base.json', config({ useDefineForClassFields: false }));
    assert.equal((await sse.nextEvent()).error, null);
    const context = {};
    runInNewContext(await (await dev.get('bundle.js')).text(), context);
    assert.equal(context.result, define);
  }
});

test('build inherits nested tsconfig paths for repository-root imports and falls back to node_modules', t => {
  const { dir } = makeProject(t, {
    'tsconfig.json': `{
      // Root paths must stay relative to this config.
      "compilerOptions": {
        "paths": {
          "*": ["./*"],
          "exact": ["./common/exact.ts"],
          "@/*": ["./common/*"],
          "priority/*": ["./common/*"],
          "priority/special": ["./common/special.ts"],
        },
      },
    }`,
    'configs/middle.json': JSON.stringify({ extends: '../tsconfig.json' }),
    'packages/app/tsconfig.json': JSON.stringify({ extends: '../../configs/middle.json' }),
    'packages/app/main.ts': `
      import { value } from 'common/lib';
      import { exact } from 'exact';
      import { deep } from '@/deep/value';
      import { special } from 'priority/special';
      import { label } from 'real-pkg';
      globalThis.result = [value, exact, deep, special, label];
    `,
    'common/lib.ts': 'export const value = 42;',
    'common/exact.ts': 'export const exact = "exact";',
    'common/deep/value.ts': 'export const deep = "deep";',
    'common/special.ts': 'export const special = "special";',
    'packages/app/node_modules/real-pkg/index.js': 'export const label = "node_modules";',
  });

  for (const flags of [[], ['--minify']]) {
    const output = flags.length ? 'prod' : 'dist';
    runBuild(dir, 'packages/app/main.ts', ['--outdir', join(dir, output), ...flags]);
    assert.deepEqual(Array.from(bundle(dir, output).result), [42, 'exact', 'deep', 'special', 'node_modules']);
  }
});

test('build uses child paths and baseUrl overrides without rebasing inherited paths incorrectly', t => {
  const { dir } = makeProject(t, {
    'configs/base.json': config({ baseUrl: './base', paths: { mapped: ['./value.ts'], old: ['./parent-old.ts'] } }),
    'configs/base/value.ts': 'export const value = "parent";',
    'configs/base/parent-old.ts': 'export const value = "parent alias";',
    'configs/base/child.ts': 'export const value = "parent baseUrl";',
    'packages/app/tsconfig.json': JSON.stringify({
      extends: '../../configs/base.json',
      compilerOptions: { paths: { child: ['./child.ts'] } },
    }),
    'packages/app/main.ts': `import { value } from 'child'; globalThis.result = value;`,
    'packages/app/child.ts': 'export const value = "wrong child";',
    'packages/app/local/value.ts': 'export const value = "child baseUrl";',
    'packages/app/local/plain.ts': 'export const value = "bare fallback";',
    'packages/app/node_modules/old/index.js': 'export const value = "node_modules";',
  });

  runBuild(dir, 'packages/app/main.ts');
  assert.equal(bundle(dir).result, 'parent baseUrl');

  writeFileSync(join(dir, 'packages/app/main.ts'), `import { value } from 'old'; globalThis.result = value;`);
  runBuild(dir, 'packages/app/main.ts');
  assert.equal(bundle(dir).result, 'node_modules');

  writeFileSync(join(dir, 'packages/app/tsconfig.json'), JSON.stringify({
    extends: '../../configs/base.json', compilerOptions: { baseUrl: './local' },
  }));
  writeFileSync(join(dir, 'packages/app/main.ts'),
    `import { value } from 'mapped'; import { value as plain } from 'plain'; globalThis.result = [value, plain];`);
  runBuild(dir, 'packages/app/main.ts');
  assert.deepEqual(Array.from(bundle(dir).result), ['child baseUrl', 'bare fallback']);
});

test('build supports package extends and gives later parents precedence', t => {
  const { dir } = makeProject(t, {
    'configs/first.json': config({ paths: { first: ['./first/value.ts'] } }),
    'configs/second.json': config({ paths: { second: ['./second/value.ts'] } }),
    'configs/first/value.ts': 'export const value = "first";',
    'configs/second/value.ts': 'export const value = "second";',
    'node_modules/@fixture/config/package.json': JSON.stringify({ tsconfig: './settings/base.json' }),
    'node_modules/@fixture/config/settings/base.json': config({ paths: { pkg: ['./value.ts'] } }),
    'node_modules/@fixture/config/settings/value.ts': 'export const value = "package";',
    'packages/app/tsconfig.json': JSON.stringify({ extends: ['../../configs/first', '../../configs/second.json'] }),
    'packages/app/main.ts': `import { value } from 'second'; globalThis.result = value;`,
  });

  runBuild(dir, 'packages/app/main.ts');
  assert.equal(bundle(dir).result, 'second');
  writeFileSync(join(dir, 'packages/app/tsconfig.json'), JSON.stringify({ extends: '@fixture/config' }));
  writeFileSync(join(dir, 'packages/app/main.ts'), `import { value } from 'pkg'; globalThis.result = value;`);
  runBuild(dir, 'packages/app/main.ts');
  assert.equal(bundle(dir).result, 'package');
});

test('build reports missing and circular tsconfig extends with the config chain', t => {
  const { dir } = makeProject(t, {
    'packages/app/tsconfig.json': JSON.stringify({ extends: '../../configs/missing.json' }),
    'packages/app/main.ts': `import 'common/lib';`,
  });

  const missing = runBuild(dir, 'packages/app/main.ts', [], { expectSuccess: false });
  assert.match(missing.stderr, /Cannot resolve tsconfig extends.*missing\.json/);
  assert.match(missing.stderr, /packages\/app\/tsconfig\.json/);

  writeFileSync(join(dir, 'packages/app/tsconfig.json'), JSON.stringify({ extends: '../../configs/a.json' }));
  const a = join(dir, 'configs');
  mkdirSync(a);
  writeFileSync(join(a, 'a.json'), JSON.stringify({ extends: '../packages/app/tsconfig.json' }));
  const cycle = runBuild(dir, 'packages/app/main.ts', [], { expectSuccess: false });
  assert.match(cycle.stderr, /Circular tsconfig extends/);
  assert.match(cycle.stderr, /packages\/app\/tsconfig\.json.*configs\/a\.json.*packages\/app\/tsconfig\.json/);
});

test('dev watches parent configs outside the entry tree and recovers when a missing parent is created', { timeout: 30_000 }, async t => {
  const { dir, startDev } = makeProject(t, {
    'packages/app/tsconfig.json': JSON.stringify({ extends: '../../configs/base.json' }),
    'packages/app/src/main.ts': `import { value } from 'mapped'; globalThis.result = value;`,
    'configs/first.ts': 'export const value = "first";',
    'configs/second.ts': 'export const value = "second";',
  });
  const dev = await startDev('packages/app/src/main.ts');
  const sse = dev.events();
  assert.match((await sse.nextEvent()).error, /Cannot resolve tsconfig extends.*base\.json/);

  const edit = async value => {
    writeFileSync(join(dir, 'configs/base.json'), config({ paths: { mapped: [`./${value}.ts`] } }));
    const event = await sse.nextEvent();
    assert.equal(event.error, null);
    assert.equal(event.cssOnly, false);
    const context = {};
    runInNewContext(await (await dev.get('bundle.js')).text(), context);
    assert.equal(context.result, value);
  };
  await edit('first');
  await edit('second');
});
