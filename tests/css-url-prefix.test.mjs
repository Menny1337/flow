import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

function origin(css, map, token, file, source) {
  const at = css.indexOf(token);
  assert.notEqual(at, -1, `Missing ${token}`);
  const lines = css.slice(0, at).split('\n');
  const mapping = decodeSourceMapV3(map).find(m =>
    m.genLine === lines.length - 1 && m.genCol === lines.at(-1).length);
  assert.ok(mapping, `Missing mapping for ${token}`);
  assert.ok(map.sources[mapping.srcIdx].endsWith(file), map.sources[mapping.srcIdx]);
  assert.equal(map.sourcesContent[mapping.srcIdx], source);
  assert.equal(mapping.origLine, source.split('\n').findIndex(line => line.includes(token)));
  assert.equal(mapping.origCol, source.split('\n')[mapping.origLine].indexOf(token));
}

test('selected CSS URL prefixes preserve host syntax and still copy local assets in hashed mapped builds', t => {
  const source = `.icon {
  mask: URL( './static/hash/icon.svg?v=1#icon' );
  cursor: url("static/hash/present.svg?size=2#cursor"), auto;
  background: url('./static/hash/escaped\\2e svg#shape');
  border-image: url(./local.svg?local=1#shape);
  --after: yes;
}`;
  const { dir } = makeProject(t, {
    'main.js': `import './main.css';`,
    'main.css': source,
    'static/hash/present.svg': 'host asset',
    'local.svg': 'local asset',
  });
  for (const minify of [false, true]) {
    const out = `dist-${minify}`;
    runBuild(dir, 'main.js', ['--outdir', out, '--css-url-prefix', 'static/', '--public-path=/cdn/',
      '--hash', '--sourcemap', ...(minify ? ['--minify'] : [])]);
    const manifest = JSON.parse(readFileSync(join(dir, out, 'manifest.json'), 'utf8'));
    const css = readFileSync(join(dir, out, manifest['bundle.css']), 'utf8');
    const map = JSON.parse(readFileSync(join(dir, out, manifest['bundle.css.map']), 'utf8'));
    assert.ok(css.includes(`URL( './static/hash/icon.svg?v=1#icon' )`));
    assert.ok(css.includes(`url("static/hash/present.svg?size=2#cursor")`));
    assert.ok(css.includes(`url('./static/hash/escaped\\2e svg#shape')`));
    assert.ok(css.includes('url("/cdn/assets/0-local.svg?local=1#shape")'));
    assert.ok(css.endsWith(`/*# sourceMappingURL=${manifest['bundle.css']}.map */\n`));
    assert.deepEqual(readdirSync(join(dir, out, 'assets')), ['0-local.svg']);
    assert.equal(readFileSync(join(dir, out, 'assets/0-local.svg'), 'utf8'), 'local asset');
    origin(css, map, '--after', 'main.css', source);
  }
});

test('CSS URL prefixes are opt-in and unrelated missing local assets still fail', t => {
  const { dir } = makeProject(t, {
    'main.js': `import './main.css';`,
    'main.css': `.host { background: url(./static/hash/icon.svg); }`,
    'static/hash/present.svg': 'host asset',
  });
  const missing = runBuild(dir, 'main.js', [], { expectSuccess: false });
  assert.match(missing.stderr, /static\/hash\/icon\.svg: No such file or directory/);
  runBuild(dir, 'main.js', ['--css-url-prefix=./static/']);
  assert.ok(readFileSync(join(dir, 'dist/bundle.css'), 'utf8').includes('url(./static/hash/icon.svg)'));
  assert.equal(existsSync(join(dir, 'dist/assets')), false);

  writeFileSync(join(dir, 'main.css'), `.host { background: url(./static/hash/present.svg); }`);
  runBuild(dir, 'main.js', []);
  assert.equal(readFileSync(join(dir, 'dist/assets/0-present.svg'), 'utf8'), 'host asset');

  writeFileSync(join(dir, 'main.css'), `.host { background: url(./static/hash/icon.svg); }
    .missing { background: url(./staticity/missing.svg); }`);
  const unrelated = runBuild(dir, 'main.js', ['--css-url-prefix', 'static/'], { expectSuccess: false });
  assert.match(unrelated.stderr, /staticity\/missing\.svg: No such file or directory/);
  assert.doesNotMatch(unrelated.stderr, /static\/hash\/icon\.svg/);

  runBuild(dir, 'main.js', ['--css-url-prefix', '*']);
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.ok(css.includes('url(./static/hash/icon.svg)'));
  assert.ok(css.includes('url(./staticity/missing.svg)'));
});

test('CSS URL prefixes apply to inline and named styles without changing JavaScript asset imports', t => {
  const { dir } = makeProject(t, {
    'main.js': `import inline from './inline.css?inline';
      import icon from './static/hash/icon.svg';
      import './main.css';
      globalThis.inline = inline;
      globalThis.icon = icon;`,
    'inline.css': `.inline { background: url('./static/hash/inline.svg?v=1#i'); }`,
    'main.css': `.main { background: url('./static/hash/icon.svg?v=2#i'); }`,
    'static/hash/icon.svg': 'javascript asset',
  });
  const flags = ['--css-url-prefix', './static/', '--sourcemap', '--minify'];
  runBuild(dir, 'main.js', flags);
  const ctx = {};
  runInNewContext(readFileSync(join(dir, 'dist/bundle.js'), 'utf8'), ctx);
  assert.ok(ctx.inline.includes(`url('./static/hash/inline.svg?v=1#i')`));
  assert.equal(ctx.icon, './assets/0-icon.svg');
  assert.equal(readFileSync(join(dir, 'dist/assets/0-icon.svg'), 'utf8'), 'javascript asset');
  assert.ok(readFileSync(join(dir, 'dist/bundle.css'), 'utf8').includes(`url('./static/hash/icon.svg?v=2#i')`));

  runBuild(dir, 'main.js', ['--library', 'cjs', '--outdir', 'named', '--css-url-prefix=static/']);
  assert.ok(readFileSync(join(dir, 'named/main.css'), 'utf8').includes(`url('./static/hash/icon.svg?v=2#i')`));
  assert.deepEqual(readdirSync(join(dir, 'named/assets')), ['main-0-icon.svg']);
});

test('explicit CSS entries honor URL prefixes while CSS @import still resolves stylesheets', t => {
  const { dir } = makeProject(t, {
    'main.js': 'globalThis.ready = true;',
    'entry.css': `@import url(./static/import.css); .entry { background: url(./static/hash/icon.svg); }`,
    'static/import.css': '.imported { color: red; }',
    'missing.css': '@import url(./static/missing.css);',
  });
  runBuild(dir, 'main.js', ['--css', 'entry.css', '--css-url-prefix', 'static/']);
  const css = readFileSync(join(dir, 'dist/bundle.css'), 'utf8');
  assert.ok(css.includes('.imported { color: red; }'));
  assert.ok(css.includes('url(./static/hash/icon.svg)'));
  assert.equal(existsSync(join(dir, 'dist/assets')), false);

  const missing = runBuild(dir, 'main.js', ['--css', 'missing.css', '--css-url-prefix', '*'],
    { expectSuccess: false });
  assert.match(missing.stderr, /Cannot resolve CSS @import '\.\/static\/missing\.css'/);
});

test('dev CSS replay keeps selected host URLs while still processing local assets', async t => {
  const { dir, startDev } = makeProject(t, {
    'app/main.js': `import './theme.css';`,
    'app/theme.css': `.icon { background: url(./static/hash/icon.svg?v=1#i); mask: url(./local.svg); }`,
    'app/local.svg': 'local',
  });
  const dev = await startDev('app/main.js', ['--css-url-prefix', 'static/', '--sourcemap']);
  const events = dev.events();
  assert.equal((await events.nextEvent()).error, null);
  const initial = await (await dev.get('bundle.css')).text();
  assert.ok(initial.includes('url(./static/hash/icon.svg?v=1#i)'));
  assert.ok(initial.includes('url("./assets/0-local.svg")'));
  assert.equal(await (await dev.get('assets/0-local.svg')).text(), 'local');

  await dev.edit('app/theme.css', `.icon { background: url('./static/hash/changed.svg?v=2#i'); mask: url(./local.svg); }`);
  const changed = await events.nextEvent();
  assert.equal(changed.error, null);
  assert.equal(changed.cssOnly, true);
  const css = await (await dev.get('bundle.css')).text();
  assert.ok(css.includes(`url('./static/hash/changed.svg?v=2#i')`));
  assert.ok(css.includes('url("./assets/0-local.svg")'));
  assert.equal(existsSync(join(dir, 'out/assets/1-changed.svg')), false);
});
