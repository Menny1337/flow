import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

function cssProject(t, files) {
  const { dir } = makeProject(t, files);
  const run = (entry, args = [], expectSuccess = true) => {
    const out = join(dir, 'dist');
    rmSync(out, { recursive: true, force: true });
    const res = runBuild(dir, entry, ['--outdir', out, ...args], { expectSuccess });
    return { ...res, out, read: name => readFileSync(join(out, name), 'utf8') };
  };
  return { dir, run };
}

test('external @import preserves nested @layer, @supports, @media, source order, minify and sourcemap', t => {
  const files = {
    'main.js': `import './entry.css';`,
    'entry.css': [
      `@import "./a/mid.css" layer(outer) supports(display: flex) screen and (min-width: 600px);`,
      `@import "./b/dup.css" screen, print;`,
      `@import "./plain.css";`,
      `@import "https://example.com/direct.css" layer(direct);`,
    ].join('\n'),
    'a/mid.css': [
      `@import "./leaf.css" layer(inner) supports((gap: 1px) or (row-gap: 1px)) (prefers-color-scheme: dark);`,
      `.mid { padding: 4px; }`,
    ].join('\n'),
    'a/leaf.css': [
      `@import url("https://example.com/leaf.css") layer(leaf) supports(selector(:has(*))) (hover: hover);`,
      `.leaf { color: red; }`,
    ].join('\n'),
    'b/dup.css': `@import "https://example.com/dup.css" (min-width: 600px);\n.dup { margin: 0; }`,
    'plain.css': `.plain { display: block; }`,
  };
  const { run } = cssProject(t, files);

  for (const minify of [false, true]) {
    const args = ['--sourcemap', '--hash', ...(minify ? ['--minify'] : [])];
    const res = run('main.js', args);
    const manifest = JSON.parse(res.read('manifest.json'));
    const cssName = manifest['bundle.css'];
    const css = res.read(cssName);
    const map = JSON.parse(res.read(`${cssName}.map`));
    const decoded = decodeSourceMapV3(map);

    const lines = css.split('\n');
    assert.equal(
      lines[0],
      '@import url("https://example.com/leaf.css") layer(outer.inner.leaf) supports(((display: flex) and ((gap: 1px) or (row-gap: 1px))) and selector(:has(*))) screen and (min-width: 600px) and (prefers-color-scheme: dark) and (hover: hover);',
    );
    assert.equal(
      lines[1],
      '@import "https://example.com/dup.css" screen and (min-width: 600px), print and (min-width: 600px);',
    );
    assert.equal(lines[2], '@import "https://example.com/direct.css" layer(direct);');

    assert.match(css, /\.leaf\s*\{\s*color:\s*red/);
    assert.match(css, /\.mid\s*\{\s*padding:\s*4px/);
    assert.match(css, /\.dup\s*\{\s*margin:\s*0/);
    assert.match(css, /\.plain\s*\{\s*display:\s*block/);
    assert.ok(css.endsWith(`/*# sourceMappingURL=${cssName}.map */\n`));

    const bodyStart = css.indexOf('\n', css.indexOf(lines[2])) + 1;
    const check = (token, path, orig = token, from = 0) => {
      const at = css.indexOf(token, from);
      assert.notEqual(at, -1, `missing ${token}`);
      const before = css.slice(0, at).split('\n');
      const m = decoded.find(x => x.genLine === before.length - 1 && x.genCol === before.at(-1).length);
      assert.ok(m, `missing mapping for ${token}`);
      assert.ok(map.sources[m.srcIdx].endsWith(path), `expected ${path}, got ${map.sources[m.srcIdx]}`);
      const srcLine = files[path].split('\n')[m.origLine];
      assert.ok(srcLine.slice(m.origCol).startsWith(orig), `expected ${orig} at ${srcLine}:${m.origCol}`);
    };
    check('@import url("https://example.com/leaf.css")', 'a/leaf.css', '@import');
    check('@import "https://example.com/dup.css"', 'b/dup.css', '@import');
    check('@import "https://example.com/direct.css"', 'entry.css', '@import');
    check('red', 'a/leaf.css', 'red', bodyStart);
    check('padding', 'a/mid.css', 'padding', bodyStart);
    check('margin', 'b/dup.css', 'margin', bodyStart);
    check('block', 'plain.css', 'block', bodyStart);
  }
});

test('CSS Modules and ?inline preserve enclosing external @import conditions', t => {
  const { run } = cssProject(t, {
    'main.js': `
      import cssText from './entry.css?inline';
      import styles from './mod.module.css';
      globalThis.cssText = cssText;
      globalThis.styles = styles;
    `,
    'entry.css': `@import "./nested.css" layer(theme) screen;`,
    'nested.css': `@import "https://example.com/theme.css" (min-width: 768px);\n.t { color: teal; }`,
    'mod.module.css': `@import "./mod-part.css" layer(widgets) supports(display: grid);\n.box { padding: 8px; }`,
    'mod-part.css': `@import "https://example.com/widget.css";\n.inner { gap: 4px; }`,
  });
  const res = run('main.js', ['--minify']);
  const ctx = {};
  runInNewContext(res.read('bundle.js'), ctx);
  assert.ok(ctx.cssText.startsWith('@import "https://example.com/theme.css" layer(theme) screen and (min-width: 768px);\n'));
  assert.match(ctx.cssText, /@layer theme\{@media screen\{\.t\{color:teal\}\}\}/);

  const bundleCss = res.read('bundle.css');
  assert.ok(bundleCss.startsWith('@import "https://example.com/widget.css" layer(widgets) supports(display: grid);\n'));
  assert.ok(bundleCss.includes(`.${ctx.styles.box}{padding:8px}`));
});

test('ordinary CSS without enclosing external @import stays unchanged', t => {
  const { run } = cssProject(t, {
    'main.js': `import './app.css';`,
    'app.css': `@import "https://example.com/font.css" screen;\n.a { color: navy; }\n`,
  });
  const res = run('main.js');
  assert.equal(res.read('bundle.css'), '@import "https://example.com/font.css" screen;\n\n.a { color: navy; }\n\n');
});

test('same nested sheet imported under distinct conditions keeps each external @import in order', t => {
  const { run } = cssProject(t, {
    'main.js': `import './entry.css';`,
    'entry.css': `@import "./shared.css" layer(first) screen;\n@import "./shared.css" layer(second) print;\n`,
    'shared.css': `@import "https://example.com/shared.css";\n.s { color: purple; }\n`,
  });
  const res = run('main.js');
  const lines = res.read('bundle.css').split('\n');
  assert.equal(lines[0], '@import "https://example.com/shared.css" layer(first) screen;');
  assert.equal(lines[1], '@import "https://example.com/shared.css" layer(second) print;');
});

test('a layered external import cannot move ahead of a local layer in a sibling sheet', t => {
  const { dir, run } = cssProject(t, {
    'main.js': `import './entry.css';`,
    'entry.css': `@import './first.css' layer(base); @import './next.css' layer(theme);`,
    'first.css': `.card { color: red }`,
    'next.css': `@import 'https://example.com/theme.css';`,
  });
  for (const flags of [[], ['--minify']]) {
    assert.match(run('main.js', flags, false).stderr, /cannot hoist external @import/);
  }
  writeFileSync(join(dir, 'entry.css'), `@import './first.css'; @import './next.css' layer(theme);`);
  for (const first of ['@layer base, theme;', '@layer base { .card { color: red } }']) {
    writeFileSync(join(dir, 'first.css'), first);
    assert.match(run('main.js', [], false).stderr, /cannot hoist external @import/);
  }
});

test('external @import surfaces clear errors for unsupported enclosing conditions', t => {
  const cases = [
    {
      name: 'anonymous enclosing layer',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@import "./b.css" layer;`,
        'b.css': `@import "https://example.com/ext.css";`,
      },
      match: /anonymous enclosing @import layer/,
    },
    {
      name: 'anonymous inner layer inside named layer',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@import "./b.css" layer(outer);`,
        'b.css': `@import "https://example.com/ext.css" layer;`,
      },
      match: /anonymous @import layer inside enclosing @layer outer/,
    },
    {
      name: 'negated media type combined with query',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@import "./b.css" not screen;`,
        'b.css': `@import "https://example.com/ext.css" (min-width: 600px);`,
      },
      match: /cannot combine negated media query 'not screen'/,
    },
    {
      name: 'layer statement before layered external @import',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@layer reset, theme;\n@import "./b.css" layer(theme);`,
        'b.css': `@import "https://example.com/ext.css";`,
      },
      match: /cannot hoist external @import with layer condition past an earlier @layer statement/,
    },
    {
      name: 'media cross product above the limit',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@import "./b.css" screen, print, speech, tv, projection;`,
        'b.css': `@import "https://example.com/ext.css" (color), (hover), (grid), (monochrome);`,
      },
      match: /media query list exceeds 16 entries/,
    },
    {
      name: 'invalid layer name',
      files: {
        'main.js': `import './a.css';`,
        'a.css': `@import "./b.css" layer(a..b);`,
        'b.css': `@import "https://example.com/ext.css";`,
      },
      match: /invalid layer name 'a\.\.b'/,
    },
  ];
  for (const tc of cases) {
    const { run } = cssProject(t, tc.files);
    const res = run('main.js', [], false);
    assert.match(res.stderr, tc.match, tc.name);
    assert.equal(existsSync(join(res.out, 'bundle.css')), false, tc.name);
  }
});

test('flow dev updates enclosing external @import conditions, reports unsupported errors, and recovers', async t => {
  const dev = await makeProject(t, {
    'main.js': `import './entry.css';`,
    'entry.css': `@import "./child.css" layer(base) screen;`,
    'child.css': `@import "https://example.com/ext.css" (min-width: 600px);\n.c { color: green; }`,
  }).startDev('main.js');
  const s0 = await dev.getState();
  assert.equal(s0.error, null);
  assert.ok((await (await dev.get('bundle.css')).text()).startsWith(
    '@import "https://example.com/ext.css" layer(base) screen and (min-width: 600px);\n',
  ));

  await dev.edit('entry.css', `@import "./child.css" layer(theme) print;`);
  const s1 = await dev.waitForState(s => s.version !== s0.version, 'condition edit');
  assert.equal(s1.error, null);
  assert.equal(s1.cssOnly, true);
  assert.ok((await (await dev.get('bundle.css')).text()).startsWith(
    '@import "https://example.com/ext.css" layer(theme) print and (min-width: 600px);\n',
  ));

  await dev.edit('entry.css', `@import "./child.css" layer;`);
  const s2 = await dev.waitForState(s => s.version !== s1.version, 'unsupported edit');
  assert.match(s2.error ?? '', /anonymous enclosing @import layer/);

  await dev.edit('entry.css', `@import "./child.css" layer(recovered) (prefers-color-scheme: dark);`);
  const s3 = await dev.waitForState(s => s.version !== s2.version, 'recovery edit');
  assert.equal(s3.error, null);
  assert.ok((await (await dev.get('bundle.css')).text()).startsWith(
    '@import "https://example.com/ext.css" layer(recovered) (prefers-color-scheme: dark) and (min-width: 600px);\n',
  ));
});
