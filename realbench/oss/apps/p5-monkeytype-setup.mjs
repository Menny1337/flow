import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function setup(root, project, { sha256, node, manager, binary, install }) {
  mkdirSync(root, { recursive: true });
  const source = join(root, '.realbench-source');
  if (!existsSync(source)) {
    const archive = join(root, '.realbench.tar.gz');
    execFileSync('curl', ['-fsSL', '--retry', '3', '--proto', '=https', '-o', archive,
      `https://codeload.github.com/${project.repo}/tar.gz/${project.ref}`]);
    assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), sha256,
      `${project.id}: unexpected source archive`);
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', root]);
    unlinkSync(archive);
    writeFileSync(source, project.ref);
  }
  assert.equal(readFileSync(source, 'utf8'), project.ref, `Use a fresh root for ${project.ref}`);

  const tools = join(root, '.realbench-tools');
  const bin = join(tools, 'node_modules/.bin');
  const stamp = join(tools, 'installed');
  const versions = `${node} ${manager} ${process.platform} ${process.arch}`;
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== versions ||
      !existsSync(join(root, binary)) || !existsSync(join(bin, 'node')) ||
      !existsSync(join(bin, manager.split('@')[0]))) {
    const platform = process.platform === 'darwin' && process.arch === 'arm64'
      ? 'node-bin-darwin-arm64' : `node-${process.platform}-${process.arch}`;
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    execFileSync('npm', ['install', '--prefix', tools, '--ignore-scripts', '--no-save',
      '--no-audit', '--no-fund', `${platform}@${node}`, manager], { cwd: root, env, stdio: 'inherit' });
    env.PATH = `${bin}:${env.PATH}`;
    assert.equal(execFileSync(join(bin, 'node'), ['-v'], { encoding: 'utf8' }).trim(), `v${node}`);
    install({ cwd: root, env, stdio: 'inherit' });
    writeFileSync(stamp, versions);
  }
  return bin;
}

export async function openOffline(page, url) {
  const { origin } = new URL(url);
  await page.route(target => target.origin !== origin, route => route.abort());
  await page.goto(url);
}
