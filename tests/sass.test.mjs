import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
