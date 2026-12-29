import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeProject, runBuild } from './project.mjs';

test('configured manifest resolves named routes and copies static and locale outputs', t => {
  const { dir } = makeProject(t, {
    'main.ts': `export const main = 1;`,
    'search.ts': `export const search = 2;`,
    'config/flow.json': JSON.stringify({
      routes: { main: 'main', search: 'search' },
      languages: ['en'],
      assets: { app: 'main.js', vendor: 'vendor.js' },
      static: { public: '.' },
      locales: { en: 'i18n/en.json', fr: { file: 'i18n/fr.js', output: 'i18n/fr.js' } },
    }),
    'config/public/favicon.ico': 'favicon',
    'config/public/images/logo.svg': '<svg></svg>',
    'config/i18n/en.json': '{"hello":"Hello"}',
    'config/i18n/fr.js': 'globalThis.fr = "Bonjour";',
  });
  const result = spawnSync(join(import.meta.dirname, '../build/flow'), ['build', '--entry', 'main=main.ts',
    '--entry', 'search=search.ts', '--manifest', 'config/flow.json', '--hash', '--outdir', 'out'],
    { cwd: dir, env: { PATH: '' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = join(dir, 'out');
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.match(manifest.files['main.js'], /^main\.[0-9a-f]{8}\.js$/);
  assert.match(manifest.files['search.js'], /^search\.[0-9a-f]{8}\.js$/);
  assert.equal(manifest.routes.main, manifest.files['main.js']);
  assert.equal(manifest.routes.search, manifest.files['search.js']);
  assert.equal(manifest.assets.app, manifest.files['main.js']);
  assert.equal(manifest.assets.vendor, 'vendor.js');
  assert.deepEqual(manifest.languages, ['en', 'fr']);
  assert.deepEqual(manifest.locales, { en: 'locales/en.json', fr: 'i18n/fr.js' });
  assert.deepEqual(manifest.static, ['favicon.ico', 'images/logo.svg']);
  assert.equal(readFileSync(join(out, 'favicon.ico'), 'utf8'), 'favicon');
  assert.equal(readFileSync(join(out, 'images', 'logo.svg'), 'utf8'), '<svg></svg>');
  assert.equal(readFileSync(join(out, 'i18n', 'fr.js'), 'utf8'), 'globalThis.fr = "Bonjour";');
});

test('CLI static and locale flags emit a manifest without hash', t => {
  const { dir } = makeProject(t, {
    'main.ts': `globalThis.answer = 42;`,
    'public/icon.svg': '<svg></svg>',
    'translations/en.json': '{"ok":true}',
  });
  runBuild(dir, 'main.ts', ['--static', 'public=static', '--locale', 'en=translations/en.json',
    '--locale-dir', 'i18n', '--outdir', 'out']);
  const out = join(dir, 'out');
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.files['bundle.js'], 'bundle.js');
  assert.deepEqual(manifest.static, ['static/icon.svg']);
  assert.deepEqual(manifest.languages, ['en']);
  assert.deepEqual(manifest.locales, { en: 'i18n/en.json' });
  assert.equal(readFileSync(join(out, 'i18n', 'en.json'), 'utf8'), '{"ok":true}');
});

test('ordinary hashed builds retain the flat filename manifest', t => {
  const { dir } = makeProject(t, { 'main.ts': `export const value = 1;` });
  runBuild(dir, 'main.ts', ['--hash']);
  const manifest = JSON.parse(readFileSync(join(dir, 'dist', 'manifest.json'), 'utf8'));
  assert.match(manifest['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  assert.equal(manifest.files, undefined);
});

test('static outputs reject collisions, traversal, symlinks and output recursion', t => {
  const { dir } = makeProject(t, {
    'main.ts': `export const value = 1;`,
    'public/bundle.js': 'do not overwrite',
    'public/ok.txt': 'ok',
  });
  const collision = runBuild(dir, 'main.ts', ['--static', 'public=.', '--outdir', 'out'], { expectSuccess: false });
  assert.match(collision.stderr, /collides with 'bundle\.js'/);
  const traversal = runBuild(dir, 'main.ts', ['--static', 'public=../escape'], { expectSuccess: false });
  assert.match(traversal.stderr, /Invalid static destination/);
  const recursive = runBuild(dir, 'main.ts', ['--static', '.=.', '--outdir', 'out'], { expectSuccess: false });
  assert.match(recursive.stderr, /contains the output directory/);
  symlinkSync(join(dir, 'public', 'ok.txt'), join(dir, 'public', 'link.txt'));
  const link = runBuild(dir, 'main.ts', ['--static', 'public/link.txt=link.txt', '--outdir', 'other'], { expectSuccess: false });
  assert.match(link.stderr, /cannot be a symlink/);
});
