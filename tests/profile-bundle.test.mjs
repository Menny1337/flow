import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { compareBundles, profileBundle } from '../scripts/profile-bundle.mjs';
import { cli as currentCli, makeProject, standaloneEnv, writeFiles } from './project.mjs';

const script = fileURLToPath(new URL('../scripts/profile-bundle.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/bundle-profile', import.meta.url));
const cli = process.env.FLOW_TEST_CLI || currentCli;

test('bundle profiling reports raw/gzip and attributed UTF-8 spans without exposing local paths', t => {
  const code = 'ab😀cd\nxy';
  const { dir } = makeProject(t, {
    'main.js': code,
    'main.js.map': JSON.stringify({
      version: 3,
      sources: ['/private/app/src/main.js', '/private/app/node_modules/.pnpm/rxjs@6/node_modules/rxjs/index.js'],
      names: [],
      mappings: 'AAAA,E,ECAA;ADAA',
    }),
  }, 'flow-profile-');
  const file = join(dir, 'main.js');
  const report = profileBundle(file, { cwd: dir });
  assert.equal(report.raw, Buffer.byteLength(code));
  assert.equal(report.gzip, gzipSync(Buffer.from(code), { level: 9 }).length);
  assert.equal(report.map, true);
  assert.equal(report.mapped, 6);
  assert.equal(report.unmapped, report.raw - report.mapped);
  assert.deepEqual(report.groups, [{ name: 'local', bytes: 4 }, { name: 'rxjs', bytes: 2 }]);
  const exact = profileBundle(file, { cwd: '/private/app', sources: true });
  assert.deepEqual(exact.groups, [{ name: 'src/main.js', bytes: 4 }, { name: 'rxjs/index.js', bytes: 2 }]);
  const cli = spawnSync(process.execPath, [script, '--sources', file], { cwd: dir, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout)[0].mapped, 6);
  assert.equal(readFileSync(file, 'utf8'), code);
});

test('bundle profiling distinguishes absent maps and generated-only spans', t => {
  const { dir } = makeProject(t, {
    'plain.js': 'plain',
    'main.js': 'abc',
    'main.js.map': '{"version":3,"sources":[],"names":[],"mappings":"A"}',
  }, 'flow-profile-');
  assert.deepEqual(profileBundle(join(dir, 'plain.js')).groups, []);
  assert.equal(profileBundle(join(dir, 'plain.js')).map, false);
  const report = profileBundle(join(dir, 'main.js'));
  assert.equal(report.mapped, 0);
  assert.equal(report.unmapped, 3);
});

function mapped(sources, names, mappings) {
  return JSON.stringify({ version: 3, sources, names, mappings });
}

test('bundle comparison reports size and attribution deltas, including removed and added sources', t => {
  const { dir } = makeProject(t, {
    'before.js': 'aaaaaa',
    'before.js.map': mapped(['/private/node_modules/@fixture/old/index.js', '/private/local.js'], [], 'AAAA,ECAA'),
    'after.js': 'bbbbbbbbb',
    'after.js.map': mapped(['/private/node_modules/@fixture/new/index.js', '/private/local.js'], [], 'AAAA,ICAA'),
  }, 'flow-profile-compare-');
  const baseline = join(dir, 'before.js');
  const current = join(dir, 'after.js');
  const report = compareBundles(baseline, current);
  assert.equal(report.files.length, 1);
  assert.equal(report.files[0].file, 'after.js');
  assert.deepEqual(report.files[0].delta, {
    raw: 3, gzip: gzipSync('bbbbbbbbb', { level: 9 }).length - gzipSync('aaaaaa', { level: 9 }).length,
    mapped: 3, unmapped: 0,
  });
  assert.equal(report.files[0].attribution, 'available');
  assert.equal(report.files[0].groupCount, 3);
  assert.deepEqual(report.files[0].groups, [
    { name: '@fixture/new', baseline: 0, current: 4, delta: 4 },
    { name: '@fixture/old', baseline: 2, current: 0, delta: -2 },
    { name: 'local', baseline: 4, current: 5, delta: 1 },
  ]);
  assert.deepEqual(report.totals.delta, report.files[0].delta);
  assert.deepEqual(report.increased, ['after.js']);
  assert.equal(compareBundles(baseline, current, { limit: 1 }).files[0].groups.length, 1);
  assert.equal(compareBundles(baseline, current, { limit: 0 }).files[0].groups.length, 3);
  assert.throws(() => compareBundles(baseline, current, { limit: -1 }), /non-negative integer/);
  assert.throws(() => compareBundles(baseline, current, { limit: 1.5 }), /non-negative integer/);
  const exact = compareBundles(baseline, current, { sources: true, cwd: '/private' });
  assert.deepEqual(exact.files[0].groups.map(group => group.name), ['@fixture/new/index.js', '@fixture/old/index.js', 'local.js']);
  const result = spawnSync(process.execPath, [script, '--compare', '--fail-on-increase', baseline, current], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Bundle size increased for: after.js/);
  assert.deepEqual(JSON.parse(result.stdout).increased, ['after.js']);
});

test('bundle comparison matches named directory entries and explicitly distinguishes missing maps', t => {
  const { dir } = makeProject(t, {
    'before/main.js': 'aaaa',
    'before/main.js.map': mapped(['/private/app/main.js'], [], 'AAAA'),
    'before/search.js': 'aaaa',
    'before/search.js.map': mapped(['/private/app/search.js'], [], 'AAAA'),
    'before/ignored.js.map': '{}',
    'after/main.js': 'aa',
    'after/main.js.map': mapped(['/private/app/main.js'], [], 'AAAA'),
    'after/search.js': 'aa',
  }, 'flow-profile-compare-');
  const before = join(dir, 'before');
  const after = join(dir, 'after');
  const report = compareBundles(before, after);
  assert.deepEqual(report.files.map(file => file.file), ['main.js', 'search.js']);
  assert.equal(report.files[0].attribution, 'available');
  assert.equal(report.files[1].attribution, 'missing-current-map');
  assert.equal(report.files[1].delta.raw, -2);
  assert.equal(report.files[1].delta.mapped, null);
  assert.equal(report.files[1].delta.unmapped, null);
  assert.deepEqual(report.files[1].groups, []);
  assert.equal(report.totals.baseline.mapped, 8);
  assert.equal(report.totals.current.mapped, null);
  assert.equal(report.totals.delta.mapped, null);
  assert.deepEqual(report.increased, []);
  const result = spawnSync(process.execPath, [script, '--compare', '--limit', '0', '--fail-on-increase', before, after],
    { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).files[1].attribution, 'missing-current-map');
  writeFiles(dir, { 'after/extra.js': 'extra', 'before/old.js': 'old' });
  assert.throws(() => compareBundles(before, after), /missing from current: old.js; missing from baseline: extra.js/);
  assert.throws(() => compareBundles(join(before, 'main.js'), after), /two bundle files or two directories/);
  assert.throws(() => compareBundles(before, join(dir, 'missing')), /ENOENT/);
  assert.throws(() => compareBundles(before, after, { limit: NaN }), /non-negative integer/);
});

test('bundle comparison reports missing baseline and missing both maps without inventing attribution', t => {
  const { dir } = makeProject(t, {
    'before.js': 'aaaa',
    'after.js': 'aa',
    'after.js.map': mapped(['/private/app/after.js'], [], 'AAAA'),
  }, 'flow-profile-compare-');
  const before = join(dir, 'before.js');
  const after = join(dir, 'after.js');
  let report = compareBundles(before, after);
  assert.equal(report.files[0].attribution, 'missing-baseline-map');
  assert.equal(report.files[0].delta.mapped, null);
  assert.deepEqual(report.files[0].groups, []);
  writeFiles(dir, { 'after.js.map': '{}' });
  const invalid = spawnSync(process.execPath, [script, '--compare', before, after], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected a Source Map v3/);
  writeFiles(dir, { 'after.js.map': 'invalid JSON' });
  const invalidJson = spawnSync(process.execPath, [script, '--compare', before, after], { encoding: 'utf8' });
  assert.equal(invalidJson.status, 1);
  assert.notEqual(invalidJson.stderr, '');
  writeFiles(dir, { 'empty/.keep': '' });
  assert.throws(() => compareBundles(before, join(dir, 'empty')), /No .js bundles/);
  writeFiles(dir, { 'plain.js': 'x' });
  report = compareBundles(before, join(dir, 'plain.js'));
  assert.equal(report.files[0].attribution, 'missing-both-maps');
  assert.equal(report.totals.delta.mapped, null);
});

test('bundle comparison can fail for a gzip-only increase', t => {
  const { dir } = makeProject(t, {
    'before.js': 'a'.repeat(1000),
    'after.js': String.fromCharCode(...Array.from({ length: 94 }, (_, index) => index + 33)),
  }, 'flow-profile-gzip-');
  const baseline = join(dir, 'before.js');
  const current = join(dir, 'after.js');
  const report = compareBundles(baseline, current);
  assert.ok(report.files[0].delta.raw < 0);
  assert.ok(report.files[0].delta.gzip > 0);
  assert.deepEqual(report.increased, ['after.js']);
  const result = spawnSync(process.execPath, [script, '--compare', '--fail-on-increase', baseline, current],
    { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Bundle size increased for: after.js/);
});

test('bundle comparison rejects invalid command options', t => {
  const { dir } = makeProject(t, { 'main.js': 'a' }, 'flow-profile-options-');
  for (const [args, message] of [
    [['--compare'], /exactly two/],
    [['--compare', 'main.js', 'main.js', 'main.js'], /exactly two/],
    [['--limit', '-1', 'main.js'], /non-negative integer/],
    [['--limit', '1.5', 'main.js'], /non-negative integer/],
    [['--limit', '2', 'main.js'], /require --compare/],
    [['--fail-on-increase', 'main.js'], /require --compare/],
    [['--unknown'], /Unknown option/],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--compare/);
});

function iconPaths() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
  let state = 0x12345678;
  return Array.from({ length: 32 }, () => {
    let path = '';
    for (let index = 0; index < 256; index++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      path += alphabet[(state >>> 24) & 63];
    }
    return path;
  });
}

function buildProfileFixture(dir, outdir, external) {
  const args = ['build', '--entry', 'main=main.js', '--entry', 'search=search.js', '--library', 'umd',
    '--global', 'main=Fixture.Main', '--global', 'search=Fixture.Search', '--outdir', outdir, '--minify', '--sourcemap'];
  if (external) args.push('--external', '@fixture/icons=global:Fixture.Icons');
  const result = spawnSync(cli, args, { cwd: dir, env: standaloneEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

function evaluateProfileFixture(dir, output, paths, external) {
  for (const order of [['main', 'search'], ['search', 'main']]) {
    const context = { events: [] };
    const icon = external ? { name: 'fixture-icon', paths } : undefined;
    if (external) context.Fixture = { Icons: { icon } };
    for (const name of order) runInNewContext(readFileSync(join(dir, output, `${name}.js`), 'utf8'), context);
    assert.deepEqual(Object.keys(context.Fixture.Main), ['main']);
    assert.deepEqual(Object.keys(context.Fixture.Search), ['search']);
    const main = context.Fixture.Main.main();
    const search = context.Fixture.Search.search();
    assert.equal(main[0], search[0]);
    assert.equal(main[1], search[1]);
    assert.equal(main[0].name, 'fixture-icon');
    assert.deepEqual(Array.from(main[0].paths), paths);
    assert.deepEqual(context.events, ['shared']);
    if (external) assert.equal(main[0], icon);
  }
}

test('a public mapped UMD fixture measures external package retention and preserves named-entry behavior', t => {
  const files = {};
  for (const name of ['package.json', 'main.js', 'search.js', 'shared.js']) {
    files[name] = readFileSync(join(fixture, name), 'utf8');
  }
  const paths = iconPaths();
  const icons = readFileSync(join(fixture, 'icons.js'), 'utf8').replace('paths: []', `paths: ${JSON.stringify(paths)}`);
  const { dir } = makeProject(t, {
    ...files,
    'node_modules/@fixture/icons/package.json': '{"name":"@fixture/icons","version":"1.0.0","main":"index.js","sideEffects":false}',
    'node_modules/@fixture/icons/index.js': icons,
  }, 'flow-profile-fixture-');
  buildProfileFixture(dir, 'before', false);
  buildProfileFixture(dir, 'after', true);
  evaluateProfileFixture(dir, 'before', paths, false);
  evaluateProfileFixture(dir, 'after', paths, true);
  const report = compareBundles(join(dir, 'before'), join(dir, 'after'));
  assert.deepEqual(report.files.map(file => file.file), ['main.js', 'search.js']);
  assert.deepEqual(report.increased, []);
  for (const file of report.files) {
    assert.equal(file.attribution, 'available');
    assert.ok(file.delta.raw < -6_000, `${file.file}: ${file.delta.raw} raw delta`);
    assert.ok(file.delta.gzip < -4_000, `${file.file}: ${file.delta.gzip} gzip delta`);
    const group = file.groups.find(group => group.name === '@fixture/icons');
    assert.ok(group && group.baseline > 6_000 && group.current === 0, `${file.file}: ${JSON.stringify(group)}`);
    assert.equal(group.delta, -group.baseline);
    assert.ok(file.groups.every(group => !group.name.includes(dir)));
    if (process.env.FLOW_BUNDLE_BENCHMARK) {
      t.diagnostic(`${file.file}: ${file.baseline.raw} / ${file.baseline.gzip} -> ${file.current.raw} / ${file.current.gzip} raw / gzip; @fixture/icons: ${group.baseline} -> ${group.current} mapped bytes`);
    }
  }
  assert.ok(report.totals.delta.raw < -12_000);
  assert.ok(report.totals.delta.gzip < -8_000);
  const command = spawnSync(process.execPath, [script, '--compare', join(dir, 'before'), join(dir, 'after')],
    { cwd: dir, encoding: 'utf8' });
  assert.equal(command.status, 0, command.stderr);
  assert.deepEqual(JSON.parse(command.stdout).files.map(file => file.file), ['main.js', 'search.js']);
  assert.doesNotMatch(command.stdout, /flow-profile-fixture-/);
});
