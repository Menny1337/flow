import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Shared by the two pnpm fixtures. Keep upstream index.html intact for Vite.
export function preparePnpm(root, project, { archiveHash, lockHash, installDir, appDir, script }) {
  mkdirSync(root, { recursive: true });
  const marker = join(root, '.realbench-ref');
  if (!existsSync(marker)) {
    const archive = join(root, '.realbench.tar.gz');
    const url = `https://codeload.github.com/${project.repo}/tar.gz/${project.ref}`;
    try {
      execFileSync('curl', ['-q', '-fsSL', '--retry', '2', '-o', archive, url], { stdio: 'inherit' });
      assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), archiveHash, url);
      execFileSync('tar', ['-xzf', archive, '-C', root, '--strip-components=1']);
    } finally {
      if (existsSync(archive)) unlinkSync(archive);
    }
    writeFileSync(marker, project.ref);
  }
  assert.equal(readFileSync(marker, 'utf8'), project.ref, `Different cached revision in ${root}`);
  const cwd = join(root, installDir);
  const lock = join(cwd, 'pnpm-lock.yaml');
  assert.equal(createHash('sha256').update(readFileSync(lock)).digest('hex'), lockHash, lock);
  assert.match(readFileSync(join(root, 'LICENSE'), 'utf8'), /^MIT License/);
  const { packageManager } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  assert.match(packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  execFileSync('npm', ['exec', '--yes', '--prefer-offline', '--ignore-scripts', `--package=${packageManager}`, '--',
    'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts'], { cwd, stdio: 'inherit' });

  const html = join(appDir, 'realbench.html');
  const source = readFileSync(join(root, appDir, 'index.html'), 'utf8');
  const tag = `<script type="module" src="${script}"></script>`;
  assert.equal(source.split(tag).length, 2, `Expected one ${tag}`);
  writeFileSync(join(root, html), source.replace(tag, ''));
  return html;
}
