import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));
const standaloneEnv = { PATH: '' };

function makeTempProject(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'vein-asset-copy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return dir;
}

function build(dir, entry, outdir) {
  return spawnSync(cli, ['build', join(dir, entry), '--outdir', outdir], {
    cwd: dir,
    env: standaloneEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('copied assets are independent of source, readable, and leave no temp files', t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': Buffer.from([0, 1, 2, 255, 42]),
  });
  const out = join(dir, 'dist');
  const res = build(dir, 'main.js', out);
  assert.equal(res.status, 0, res.stderr || res.stdout);

  const assetsDir = join(out, 'assets');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);
  const copied = join(assetsDir, '0-a.bin');
  assert.equal(lstatSync(copied).isFile(), true);
  assert.equal(statSync(copied).nlink, 1);
  assert.notEqual(statSync(copied).ino, statSync(join(dir, 'a.bin')).ino);
  assert.deepEqual(readFileSync(copied), Buffer.from([0, 1, 2, 255, 42]));
  assert.equal(statSync(copied).mode & 0o444, 0o444, 'Copied asset should remain readable');

  // Mutating and removing the source must not affect the emitted asset.
  writeFileSync(join(dir, 'a.bin'), Buffer.from([9, 9, 9]));
  assert.deepEqual(readFileSync(copied), Buffer.from([0, 1, 2, 255, 42]));
  rmSync(join(dir, 'a.bin'));
  assert.deepEqual(readFileSync(copied), Buffer.from([0, 1, 2, 255, 42]));
});

test('asset copy overwrites existing files and replaces symlinks without mutating their targets', t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': 'fresh payload',
    'external-target.bin': 'do not overwrite',
  });
  const out = join(dir, 'dist');
  const assetsDir = join(out, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  // First build overwrites a pre-existing regular file.
  const target = join(assetsDir, '0-a.bin');
  writeFileSync(target, 'stale payload');
  let res = build(dir, 'main.js', out);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(readFileSync(target, 'utf8'), 'fresh payload');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);

  // Second build replaces a planted symlink without modifying its target.
  rmSync(target);
  symlinkSync(join(dir, 'external-target.bin'), target);
  res = build(dir, 'main.js', out);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(readFileSync(target, 'utf8'), 'fresh payload');
  assert.equal(readFileSync(join(dir, 'external-target.bin'), 'utf8'), 'do not overwrite');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);
});

test('asset copy reports write errors and leaves no temp files behind', {
  skip: process.getuid?.() === 0 && 'Permission checks are bypassed as root',
}, t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': 'payload',
  });
  const out = join(dir, 'dist');
  const assetsDir = join(out, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  chmodSync(assetsDir, 0o555);
  t.after(() => {
    if (existsSync(assetsDir)) chmodSync(assetsDir, 0o755);
  });

  const res = build(dir, 'main.js', out);
  assert.notEqual(res.status, 0);
  assert.ok(res.stderr.trim().length > 0, 'Expected write error on stderr');
  assert.deepEqual(readdirSync(assetsDir), []);
  assert.equal(existsSync(join(assetsDir, '0-a.bin')), false);
});
