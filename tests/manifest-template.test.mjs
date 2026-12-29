import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeProject, runBuild } from './project.mjs';

test('host manifest templates preserve nested schemas and substitute hashed outputs', t => {
  const { dir } = makeProject(t, {
    'main.ts': 'export const value = 42;',
    'host.json': JSON.stringify({
      version: '1.0',
      supportedLanguages: 'en,fr',
      routeStates: [{ name: 'Home', path: '/home', component: 'Home' }],
      assets: [{ name: '{{output:main}}', deps: ['strings'], hasMock: true },
        { name: 'strings', path: 'locale/{language}/STATIC_HASH.js' }],
      metadata: { bool: true, number: 3 },
    }),
  });
  runBuild(dir, 'main.ts', ['--library', 'umd', '--hash', '--outdir', 'out',
    '--manifest-template', 'host.json', '--manifest-replace', 'STATIC_HASH=abc123']);
  const out = join(dir, 'out');
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.match(manifest.assets[0].name, /^main\.[0-9a-f]{8}\.js$/);
  assert.deepEqual(manifest.routeStates, [{ name: 'Home', path: '/home', component: 'Home' }]);
  assert.deepEqual(manifest.assets[0].deps, ['strings']);
  assert.equal(manifest.assets[0].hasMock, true);
  assert.equal(manifest.assets[1].path, 'locale/{language}/abc123.js');
  assert.equal(manifest.supportedLanguages, 'en,fr');
  assert.deepEqual(manifest.metadata, { bool: true, number: 3 });
});

test('template validation rejects unknown outputs and malformed JSON', t => {
  const { dir } = makeProject(t, {
    'main.ts': 'globalThis.value = 42;',
    'unknown.json': '{"name":"{{output:missing}}"}',
    'broken.json': '{"name":',
  });
  let result = runBuild(dir, 'main.ts', ['--manifest-template', 'unknown.json'], { expectSuccess: false });
  assert.match(result.stderr, /Unknown manifest output 'missing'/);
  result = runBuild(dir, 'main.ts', ['--manifest-template', 'broken.json'], { expectSuccess: false });
  assert.match(result.stderr, /Invalid manifest template|Invalid JSON/);
  result = runBuild(dir, 'main.ts', ['--manifest-replace', 'X=Y'], { expectSuccess: false });
  assert.match(result.stderr, /requires --manifest-template/);
});
