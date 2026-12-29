import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

test('legacy folder mappings resolve physical package subpaths', t => {
  const { dir } = makeProject(t, {
    'main.js': `import { value } from 'fixture/src/assoc'; globalThis.result = value;`,
    'node_modules/fixture/package.json': JSON.stringify({ exports: { './src/': './src/' } }),
    'node_modules/fixture/src/assoc.js': 'export const value = 42;',
  });
  runBuild(dir, 'main.js', ['--minify']);
  const context = {};
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), context);
  assert.equal(context.result, 42);
});
