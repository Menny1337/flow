import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeProject } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));
const sassBin = process.platform !== 'win32' && process.env.FLOW_SASS ? resolve(process.env.FLOW_SASS) : null;

function makeTempProject(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-sass-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return dir;
}

function makeCountingSass(dir) {
  const pidFile = join(dir, '.sass-pids');
  const wrapper = join(dir, 'sass-counter');
  writeFileSync(wrapper, '#!/bin/sh\necho $$ >> .sass-pids\nexec "$REAL_SASS" "$@"\n', { mode: 0o755 });
  return {
    env: { PATH: '/bin:/usr/bin', FLOW_SASS: wrapper, REAL_SASS: sassBin },
    pids: () => readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number),
  };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function origin(css, map, token, file, source, original = token) {
  const at = css.indexOf(token);
  assert.notEqual(at, -1, `Missing ${token}`);
  const lines = css.slice(0, at).split('\n');
  const mapping = decodeSourceMapV3(map).find(m =>
    m.genLine === lines.length - 1 && m.genCol === lines.at(-1).length);
  assert.ok(mapping, `Missing mapping for ${token}`);
  assert.ok(map.sources[mapping.srcIdx].endsWith(file), map.sources[mapping.srcIdx]);
  assert.equal(map.sourcesContent[mapping.srcIdx], source);
  const sourceLines = source.split('\n');
  const line = sourceLines.findIndex(text => text.includes(original));
  assert.notEqual(line, -1, `Missing ${original} in ${file}`);
  assert.equal(mapping.origLine, line, token);
  assert.equal(mapping.origCol, sourceLines[line].indexOf(original), token);
}

test('Sass prelude file and inline data reach entries and imported modules without shifting source maps', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const files = {
    'main.js': `import './main.scss'; import './indented.sass'; import css from './inline.scss?inline'; globalThis.inline = css;`,
    'main.scss': `@use './modern';\n@import './legacy';\n.icon { background: url('./static/#{$staticFolderHash}/icon.svg'); --entry-token: #{$spacing}; }`,
    'modern.scss': `.modern { --modern-token: #{$accent}; }`,
    'legacy.scss': `.legacy { --legacy-token: #{$accent}; }`,
    'indented.sass': `@use './modern'\n.indented\n  --indented-token: #{$spacing}\n`,
    'inline.scss': `.inline { --inline-token: #{$accent}; }`,
    'prelude.scss': `$staticFolderHash: 'first';\n$accent: red;\n.prelude { --prelude-token: #{$accent}; }`,
    'static/first/icon.svg': 'first icon',
  };
  const dir = makeTempProject(t, files);
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin };
  const run = args => spawnSync(cli, ['build', 'main.js', '--outdir', 'dist', ...args], {
    cwd: dir, env, encoding: 'utf8', timeout: 30_000,
  });
  const missing = run([]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Undefined variable/);

  for (const minify of [false, true]) {
    const flags = ['--sass-prepend=prelude.scss', '--sass-prepend-data', '$accent: blue; $spacing: 3px;',
      '--sourcemap', ...(minify ? ['--minify'] : [])];
    const built = run(flags);
    assert.equal(built.status, 0, built.stderr || built.stdout);
    const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
    const map = JSON.parse(readFileSync(join(dir, 'dist/bundle.css.map'), 'utf8'));
    assert.match(css, /--entry-token:\s*3px/);
    assert.match(css, /--modern-token:\s*blue/);
    assert.match(css, /--legacy-token:\s*blue/);
    assert.match(css, /--indented-token:\s*3px/);
    assert.match(css, /--prelude-token:\s*red/);
    assert.match(css, /url\("\.\/assets\/0-icon\.svg"\)/);
    assert.equal(readFileSync(join(dir, 'dist/assets/0-icon.svg'), 'utf8'), 'first icon');
    assert.match(readFileSync(join(dir, 'dist/bundle.js'), 'utf8'), /--inline-token:\s*blue/);
    origin(css, map, 'background', 'main.scss', files['main.scss']);
    origin(css, map, '--entry-token', 'main.scss', files['main.scss']);
    origin(css, map, '--modern-token', 'modern.scss', files['modern.scss']);
    origin(css, map, '--legacy-token', 'legacy.scss', files['legacy.scss']);
    origin(css, map, '--indented-token', 'indented.sass', files['indented.sass']);
    origin(css, map, '--prelude-token', 'prelude.scss', files['prelude.scss']);
  }
});

test('Sass prelude works on direct entries and leaves ordinary Sass unchanged', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const dir = makeTempProject(t, {
    'main.scss': `.icon { background: url('./static/#{$staticFolderHash}/icon.svg'); }`,
    'plain.scss': `.plain { color: red; }`,
    'static/hash/icon.svg': 'icon',
  });
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin };
  const run = (entry, flags = []) => spawnSync(cli, ['build', entry, '--outdir', 'dist', ...flags], {
    cwd: dir, env, encoding: 'utf8', timeout: 30_000,
  });
  const plain = run('plain.scss');
  assert.equal(plain.status, 0, plain.stderr || plain.stdout);
  const baseline = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.match(baseline, /\.plain \{\s*color: red;\s*\}/);
  assert.equal(run('plain.scss', ['--sass-prepend-data=']).status, 0);
  assert.equal(readFileSync(join(dir, 'dist/bundle.css'), 'utf8'), baseline);
  const flags = ['--sass-prepend-data=$staticFolderHash: "wrong";',
    '--sass-prepend-data=$staticFolderHash: "hash";', '--sourcemap'];
  const result = run('main.scss', flags);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.match(css, /url\("\.\/assets\/0-icon\.svg"\)/);
  assert.equal(readFileSync(join(dir, 'dist/assets/0-icon.svg'), 'utf8'), 'icon');
  assert.equal(run('plain.scss').status, 0);
  assert.equal(readFileSync(join(dir, 'dist/bundle.css'), 'utf8'), baseline);
});

test('Sass preludes resolve package modules, relative file imports and inline source maps', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const inline = `.inline-prelude { --inline-prelude-token: yes; }`;
  const files = {
    'main.js': `import './plain.css';`,
    'plain.css': `.plain { color: red; }`,
    'entry.scss': `@use '@fixture/theme'; @use './plain-sass.css'; @import './legacy.css'; .entry { --entry-token: #{$gap}; }`,
    'plain-sass.css': `.sass-css { --plain-token: yes; }`,
    'legacy.css': `.legacy-css { --legacy-css-token: yes; }`,
    'shared/prelude.sass': `@use 'tokens'\n$gap: tokens.$gap\n`,
    'shared/_tokens.scss': `$gap: 7px;`,
    'node_modules/@fixture/theme/_index.scss': `@use 'sass:math'; .package { --package-token: #{math.div($gap, 1)}; }`,
  };
  const dir = makeTempProject(t, files);
  const result = spawnSync(cli, ['build', 'main.js', '--css', 'entry.scss', '--sass-prepend', 'shared/prelude.sass',
    '--sass-prepend-data', inline, '--sourcemap', '--outdir', 'dist'], {
    cwd: dir, env: { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  const map = JSON.parse(readFileSync(join(dir, 'dist/bundle.css.map'), 'utf8'));
  assert.match(css, /--entry-token:\s*7px/);
  assert.match(css, /--package-token:\s*7px/);
  assert.match(css, /--inline-prelude-token:\s*yes/);
  assert.match(css, /--plain-token:\s*yes/);
  assert.match(css, /--legacy-css-token:\s*yes/);
  assert.match(css, /\.plain\s*\{\s*color:\s*red/);
  origin(css, map, '--package-token', 'node_modules/@fixture/theme/_index.scss',
    files['node_modules/@fixture/theme/_index.scss']);
  origin(css, map, '--entry-token', 'entry.scss', files['entry.scss']);
  origin(css, map, '--inline-prelude-token', 'flow:prelude-data/1', inline);
});

test('Sass prelude reaches module-scoped legacy imports through symlinked package paths', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const files = {
    'main.scss': `@import './component';\n.entry { --entry-token: #{$staticFolderHash}; }`,
    'component.scss': `@use 'sass:math';\n@import '~@fixture/cas/src/app/styles/settings';\n.component { width: math.div(8px, 2); --component-token: #{$assets}; }`,
    'packages/cas/src/app/styles/_settings.scss': `$assets: './static/#{$staticFolderHash}';\n.settings { --settings-token: #{$staticFolderHash}; }`,
  };
  const dir = makeTempProject(t, files);
  mkdirSync(join(dir, 'node_modules/@fixture'), { recursive: true });
  symlinkSync('../../packages/cas', join(dir, 'node_modules/@fixture/cas'), 'dir');
  const result = spawnSync(cli, ['build', 'main.scss', '--outdir', 'dist', '--sourcemap',
    '--sass-prepend-data', '$staticFolderHash: benchmark_hash;'], {
    cwd: dir, env: { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin }, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  const map = JSON.parse(readFileSync(join(dir, 'dist/bundle.css.map'), 'utf8'));
  assert.match(css, /--entry-token:\s*benchmark_hash/);
  assert.match(css, /--component-token:\s*\.\/static\/benchmark_hash/);
  assert.match(css, /--settings-token:\s*benchmark_hash/);
  assert.match(css, /width:\s*4px/);
  origin(css, map, '--component-token', 'component.scss', files['component.scss']);
  origin(css, map, '--settings-token', '/src/app/styles/_settings.scss',
    files['packages/cas/src/app/styles/_settings.scss']);
});

test('selected Sass CSS URLs stay host-managed across mapped partials and inline output', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const files = {
    'main.js': `import './main.scss'; import inline from './inline.scss?inline'; globalThis.inline = inline;`,
    'main.scss': `@use './parts/theme'; .entry { background: url('./static/#{$staticFolderHash}/entry.svg?e=1#i'); }`,
    'parts/_theme.scss': `.theme { background: url('./static/#{$staticFolderHash}/images/select.caret.down.svg?size=2#i'); mask: url('./local.svg#mask'); --after: yes; }`,
    'parts/local.svg': 'local asset',
    'static/benchmark_hash/entry.svg': 'host asset',
    'inline.scss': `.inline { background: url(./static/#{$staticFolderHash}/inline.svg?v=1#i); }`,
  };
  const dir = makeTempProject(t, files);
  const env = { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin };
  for (const entry of ['main.js', 'main.scss']) {
    for (const minify of [false, true]) {
      const out = `dist-${entry}-${minify}`;
      const result = spawnSync(cli, ['build', entry, '--outdir', out, '--css-url-prefix', 'static/',
        '--sass-prepend-data=$staticFolderHash: benchmark_hash;', '--sourcemap', ...(minify ? ['--minify'] : [])], {
        cwd: dir, env, encoding: 'utf8', timeout: 30_000,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const css = readFileSync(join(dir, out, 'bundle.css'), 'utf8');
      const map = JSON.parse(readFileSync(join(dir, out, 'bundle.css.map'), 'utf8'));
      assert.match(css, /url\(['"]?\.\/static\/benchmark_hash\/images\/select\.caret\.down\.svg\?size=2#i['"]?\)/, css);
      assert.match(css, /url\(['"]?\.\/static\/benchmark_hash\/entry\.svg\?e=1#i['"]?\)/, css);
      assert.ok(css.includes('url("./assets/0-local.svg#mask")'));
      assert.equal(readFileSync(join(dir, out, 'assets/0-local.svg'), 'utf8'), 'local asset');
      assert.deepEqual(readdirSync(join(dir, out, 'assets')), ['0-local.svg']);
      origin(css, map, '--after', 'parts/_theme.scss', files['parts/_theme.scss']);
      if (entry === 'main.js') {
        assert.ok(readFileSync(join(dir, out, 'bundle.js'), 'utf8')
          .includes('static/benchmark_hash/inline.svg?v=1#i'));
      }
    }
  }
});

test('dev invalidates Sass entries when an external prelude file changes', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, async t => {
  const { startDev } = makeProject(t, {
    'app/main.js': `import './theme.scss';`,
    'app/theme.scss': `.icon { background: url('./static/#{$staticFolderHash}/icon.svg'); }`,
    'app/static/first/icon.svg': 'first icon',
    'app/static/second/icon.svg': 'second icon',
    'shared/prelude.scss': `$staticFolderHash: 'first';`,
  });
  const dev = await startDev('app/main.js', ['--sass-prepend', 'shared/prelude.scss', '--sourcemap'],
    { PATH: '/bin:/usr/bin', FLOW_SASS: sassBin });
  const events = dev.events();
  assert.equal((await events.nextEvent()).error, null);
  async function icon() {
    const css = await (await dev.get('bundle.css')).text();
    return (await dev.get(css.match(/url\("([^"]+)"\)/)[1])).text();
  }
  assert.equal(await icon(), 'first icon');
  await dev.edit('shared/prelude.scss', `$staticFolderHash: 'second';`);
  const changed = await events.nextEvent();
  assert.equal(changed.error, null);
  assert.equal(changed.cssOnly, true);
  assert.equal(await icon(), 'second icon');
  await dev.edit('shared/prelude.scss', '$staticFolderHash: ;');
  assert.match((await events.nextEvent()).error, /prelude\.scss/);
  await dev.edit('shared/prelude.scss', `$staticFolderHash: 'first';`);
  assert.equal((await events.nextEvent()).error, null);
  assert.equal(await icon(), 'first icon');
});

test('multiple Sass sheets including ?inline and id >= 128 reuse one compiler and leave no orphan', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const count = 130;
  const files = {
    'node_modules/pkg/theme.scss': '.from-tilde { color: teal; }',
  };
  const imports = [];
  for (let i = 0; i < count; i++) {
    const name = `s${i}.scss`;
    files[name] = i === 0
      ? `@import '~pkg/theme'; .rule-${i} { width: ${i + 1}px; }`
      : `.rule-${i} { width: ${i + 1}px; }`;
    imports.push(`import './${name}';`);
  }
  files['inline.scss'] = '$gap: 7px; .inlined { margin: $gap; }';
  imports.push(`import inlined from './inline.scss?inline';`);
  imports.push('globalThis.inlinedCss = inlined;');
  files['main.js'] = imports.join('\n');

  const dir = makeTempProject(t, files);
  const counter = makeCountingSass(dir);
  const result = spawnSync(cli, ['build', join(dir, 'main.js'), '--outdir', join(dir, 'dist'), '--minify'], {
    cwd: dir, env: counter.env, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(counter.pids().length, 1, 'Expected all Sass compilations in one build to reuse a single process');

  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.match(css, /\.from-tilde\{color:teal\}/);
  assert.match(css, /\.rule-0\{width:1px\}/);
  assert.match(css, /\.rule-129\{width:130px\}/);

  const js = readFileSync(join(dir, 'dist/bundle.js'), 'utf8');
  assert.match(js, /\.inlined\{margin:7px\}/);

  for (const pid of counter.pids()) {
    assert.equal(isAlive(pid), false, `Expected Dart Sass pid ${pid} to be terminated after build`);
  }
});

test('failing Sass compilation exits cleanly without leaking compiler process', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const dir = makeTempProject(t, {
    'main.js': `import './ok.scss'; import './bad.scss';`,
    'ok.scss': '.ok { color: green; }',
    'bad.scss': '.bad { color: ; }',
  });
  const counter = makeCountingSass(dir);
  const result = spawnSync(cli, ['build', join(dir, 'main.js'), '--outdir', join(dir, 'dist')], {
    cwd: dir, env: counter.env, encoding: 'utf8', timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /bad\.scss:/);
  assert.equal(counter.pids().length, 1, 'Expected both sheets to reuse the single embedded compiler');
  for (const pid of counter.pids()) {
    assert.equal(isAlive(pid), false, `Expected Dart Sass pid ${pid} to be terminated after error`);
  }
});

test('wide wrapper builds start Sass in DFS order and close it on later failures', {
  skip: !sassBin && 'Set FLOW_SASS to the standalone Dart Sass executable',
}, t => {
  const scripts = Array.from({ length: 24 }, (_, i) => `dep${i}.js`);
  const dir = makeTempProject(t, {
    'main.js': `import './first.js'; import './theme.scss'; import './other.scss';
      ${scripts.map(name => `import './${name}';`).join('\n')}
      module.exports = 1;`,
    'first.js': `import './missing-first.js';`,
    'theme.scss': '.theme { color: ; }',
    'other.scss': '.other { color: blue; }',
    ...Object.fromEntries(scripts.map(name => [name, 'module.exports = 1;'])),
    'dep0.js': `import './missing-last.js';`,
  });
  const counter = makeCountingSass(dir);
  const build = () => spawnSync(cli, ['build', 'main.js', '--outdir', 'dist', '--minify'], {
    cwd: dir, env: counter.env, encoding: 'utf8', timeout: 30_000,
  });
  assert.match(build().stderr, /missing-first\.js/);
  assert.equal(existsSync(join(dir, '.sass-pids')), false);
  writeFileSync(join(dir, 'first.js'), 'module.exports = 1;');
  assert.match(build().stderr, /theme\.scss:/);
  writeFileSync(join(dir, 'theme.scss'), '.theme { color: red; }');
  assert.match(build().stderr, /missing-last\.js/);
  assert.equal(counter.pids().length, 2);
  for (const pid of counter.pids()) assert.equal(isAlive(pid), false);
});

test('a failing Sass executable reports its diagnostic', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempProject(t, {
    'main.js': `import './a.scss';`,
    'a.scss': '.a { color: red; }',
  });
  const fake = join(dir, 'fake-sass');
  writeFileSync(fake, '#!/bin/sh\necho "boom" >&2\nexit 1\n', { mode: 0o755 });
  const result = spawnSync(cli, ['build', join(dir, 'main.js'), '--outdir', join(dir, 'dist')], {
    cwd: dir, env: { PATH: '/bin:/usr/bin', FLOW_SASS: fake }, encoding: 'utf8', timeout: 10_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /a\.scss:.*Dart Sass.*boom/);
});
