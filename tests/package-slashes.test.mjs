import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';

test('package subpaths normalize repeated separators without weakening exports', t => {
  const { dir } = makeProject(t, {
    'main.js': `import { value } from '@scope/pkg//utils'; globalThis.result = value;`,
    'node_modules/@scope/pkg/package.json': JSON.stringify({ exports: { './utils': './utils.js' } }),
    'node_modules/@scope/pkg/utils.js': 'export const value = 42;',
  });
  runBuild(dir, 'main.js', ['--minify']);
  const context = {};
  runInNewContext(readFileSync(join(dir, 'dist', 'bundle.js'), 'utf8'), context);
  assert.equal(context.result, 42);
});

test('package normalization preserves traversal and unexported subpath failures', t => {
  const { dir } = makeProject(t, {
    'main.js': `import '@scope/pkg//private';`,
    'node_modules/@scope/pkg/package.json': JSON.stringify({ exports: { './utils': './utils.js' } }),
    'node_modules/@scope/pkg/private.js': '',
  });
  const result = runBuild(dir, 'main.js', [], { expectSuccess: false });
  assert.match(result.stderr, /Cannot resolve export/);
});
