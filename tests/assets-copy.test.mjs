import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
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

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));
const standaloneEnv = { PATH: '' };

function makeTempProject(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-asset-copy-'));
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
  const info = lstatSync(copied);
  assert.ok(info.isFile());
  if (process.platform !== 'win32') {
    assert.equal(info.mode & 0o777, statSync(join(out, 'bundle.js')).mode & 0o777);
  }

  // Mutating and removing the source must not affect the emitted asset.
  writeFileSync(join(dir, 'a.bin'), Buffer.from([9, 9, 9]));
  assert.deepEqual(readFileSync(copied), Buffer.from([0, 1, 2, 255, 42]));
  rmSync(join(dir, 'a.bin'));
  assert.deepEqual(readFileSync(copied), Buffer.from([0, 1, 2, 255, 42]));
});

test('asset copy overwrites existing files', t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': 'fresh payload',
  });
  const out = join(dir, 'dist');
  const assetsDir = join(out, 'assets');
  mkdirSync(assetsDir, { recursive: true });

  const target = join(assetsDir, '0-a.bin');
  writeFileSync(target, 'stale payload');
  const res = build(dir, 'main.js', out);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(readFileSync(target, 'utf8'), 'fresh payload');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);
});

test('asset copy replaces symlinks without mutating their targets', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': 'fresh payload',
    'external-target.bin': 'do not overwrite',
  });
  const out = join(dir, 'dist');
  const assetsDir = join(out, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const target = join(assetsDir, '0-a.bin');
  symlinkSync(join(dir, 'external-target.bin'), target);
  const res = build(dir, 'main.js', out);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(readFileSync(target, 'utf8'), 'fresh payload');
  assert.equal(readFileSync(join(dir, 'external-target.bin'), 'utf8'), 'do not overwrite');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);
});

test('asset copy reports write errors and leaves no temp files behind', t => {
  const dir = makeTempProject(t, {
    'main.js': `import a from './a.bin'; globalThis.a = a;`,
    'a.bin': 'payload',
  });
  const out = join(dir, 'dist');
  const assetsDir = join(out, 'assets');
  const target = join(assetsDir, '0-a.bin');
  mkdirSync(target, { recursive: true });

  const res = build(dir, 'main.js', out);
  assert.ifError(res.error);
  assert.ok(res.status > 0);
  assert.ok(res.stderr.trim().length > 0, 'Expected write error on stderr');
  assert.deepEqual(readdirSync(assetsDir), ['0-a.bin']);
  assert.ok(statSync(target).isDirectory());
});
