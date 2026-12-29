import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { profileBundle } from '../scripts/profile-bundle.mjs';
import { makeProject } from './project.mjs';

const script = fileURLToPath(new URL('../scripts/profile-bundle.mjs', import.meta.url));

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
