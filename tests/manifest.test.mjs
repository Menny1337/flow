import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { cli, makeProject, runBuild, standaloneEnv } from './project.mjs';

test('a package template resolves named UMD entries, a CDN chunk and content-hashed copies', async t => {
  const { dir } = makeProject(t, {
    'app.js': `import lib from 'lib'; export const info = lib; export const load = () => import('./panel.js');`,
    'panel.js': 'export default 42;',
    'tools.js': 'export const tools = true;',
    'config/lib.js': 'globalThis.Lib = {};',
    'config/fr.js': 'globalThis.fr = "Bonjour";',
    'config/public/icon.svg': '<svg/>',
    'config/assets.json': JSON.stringify({
      static: { public: 'static', 'lib.js': 'vendor/lib.[contenthash].js' },
      locales: { fr: { file: 'fr.js', output: 'locale/fr/[contenthash].js' } },
    }),
    'template.json': JSON.stringify({
      entries: ['{{output:app}}', '{{output:tools.js}}'],
      panel: '{{output:chunk-app-panel.js}}',
      vendor: '{{output:vendor/lib.[contenthash].js}}',
      locales: { fr: '{{output:locale/fr/[contenthash].js}}' },
    }),
  });
  const result = spawnSync(cli, ['build', '--entry', 'app=app.js', '--entry', 'tools=tools.js',
    '--library', 'umd', '--global', 'app=Site.App', '--global', 'tools=Site.Tools',
    '--minify', '--hash', '--external', 'lib=global:Lib', '--public-path', 'https://cdn.example.test/pkg',
    '--manifest', 'config/assets.json', '--manifest-template', 'template.json', '--outdir', 'dist/pkg'],
  { cwd: dir, env: standaloneEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = join(dir, 'dist/pkg');
  const read = path => readFileSync(join(out, path), 'utf8');
  const { entries, panel, vendor, locales } = JSON.parse(read('manifest.json'));
  assert.match(entries[0], /^app\.[0-9a-f]{8}\.js$/);
  assert.match(entries[1], /^tools\.[0-9a-f]{8}\.js$/);
  assert.match(panel, /^chunk-app-panel\.[0-9a-f]{8}\.js$/);
  assert.match(vendor, /^vendor\/lib\.[0-9a-f]{8}\.js$/);
  assert.match(locales.fr, /^locale\/fr\/[0-9a-f]{8}\.js$/);
  assert.equal(read(vendor), 'globalThis.Lib = {};');
  assert.equal(read(locales.fr), 'globalThis.fr = "Bonjour";');
  assert.equal(read('static/icon.svg'), '<svg/>');
  const context = {
    URL,
    document: {
      currentScript: { src: 'https://host.example.test/app.js' },
      createElement: () => ({}),
      head: { appendChild(script) {
        assert.equal(script.src, `https://cdn.example.test/pkg/${panel}`);
        runInNewContext(read(panel), context);
        script.onload();
      } },
    },
  };
  for (const path of [vendor, ...entries]) runInNewContext(read(path), context);
  assert.equal(context.Site.App.info, context.Lib);
  assert.equal(context.Site.Tools.tools, true);
  assert.equal((await context.Site.App.load()).default, 42);
});

test('copy hashes use file bytes and structured manifest paths track edits without --hash', t => {
  const { dir } = makeProject(t, {
    'main.js': 'export const x = 1;',
    'asset.bin': 'abc',
    'en.json': '{}',
    'public/[contenthash].txt': 'literal filename',
    'host.json': JSON.stringify({ assets: { data: 'data.[contenthash].bin' } }),
  });
  const build = () => {
    runBuild(dir, 'main.js', ['--manifest', 'host.json', '--static', 'asset.bin=data.[contenthash].bin',
      '--static', 'public=public', '--locale', 'en=en.json', '--locale-dir', 'lang/[contenthash]']);
    return JSON.parse(readFileSync(join(dir, 'dist/manifest.json'), 'utf8'));
  };
  const first = build();
  assert.equal(first.assets.data, 'data.6437b3ac.bin');
  assert.equal(first.files['data.[contenthash].bin'], first.assets.data);
  assert.deepEqual(first.static, [first.assets.data, 'public/[contenthash].txt']);
  assert.match(first.locales.en, /^lang\/[0-9a-f]{8}\/en\.json$/);
  assert.equal(readFileSync(join(dir, 'dist', first.locales.en), 'utf8'), '{}');
  const bytes = Buffer.from([255, 0, 128]);
  writeFileSync(join(dir, 'asset.bin'), bytes);
  const next = build();
  assert.notEqual(next.assets.data, first.assets.data);
  assert.equal(next.locales.en, first.locales.en);
  assert.deepEqual(readFileSync(join(dir, 'dist', next.assets.data)), bytes);
});

test('copy patterns reject ambiguous destinations and collisions after expansion', t => {
  const { dir } = makeProject(t, { 'main.js': '', 'public/a': 'abc', 'b': 'other' });
  const fail = (...args) => runBuild(dir, 'main.js', args, { expectSuccess: false }).stderr;
  assert.match(fail('--static', 'public=dir/[contenthash]'), /requires a file/);
  assert.match(fail('--static', 'public/a=[contenthash]', '--static', 'b=6437b3ac'), /collides with '6437b3ac'/);
  assert.match(fail('--static', 'public/a=[contenthash]', '--static', 'b=[contenthash]'), /collides with '\[contenthash\]'/);
  symlinkSync(join(dir, 'public'), join(dir, 'dist/vendor'), 'dir');
  assert.match(fail('--static', 'public/a=vendor/[contenthash].js'), /Invalid static or locale output directory/);
  assert.match(fail('--static', 'public=vendor/nested'), /Invalid static or locale output directory/);
});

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
