import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const project = {
  id: 'takenote',
  repo: 'taniarascia/takenote',
  ref: 'e0eddbb9a21ae4cf4c4c7c183f29cfd666e08331',
  entry: 'src/client/index.tsx',
  notes: 'MIT (LICENSE), package-lock.json (v2). Local demo, not the Express server. ' +
    'The original requires webpack 5.1.3 and node-sass 4.14.1, which predate Node 26.',
};

export async function prepare({ root, current }) {
  const ready = join(root, 'node_modules', `.realbench-${project.ref}`);
  if (!existsSync(ready)) {
    await mkdir(root, { recursive: true });
    const archive = execFileSync('curl', ['-qfsSL', '--retry', '2',
      `https://codeload.github.com/${project.repo}/tar.gz/${project.ref}`], { maxBuffer: 8 << 20 });
    execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: root, input: archive });
    execFileSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root });
    await writeFile(ready, '');
  }

  if (current) {
    // Remove only the links that older current fixtures added to cached installs.
    for (const name of ['stream', 'path']) {
      const link = join(root, 'node_modules', name);
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === `${name}-browserify`) {
        unlinkSync(link);
      }
    }
  }
  const template = await readFile(join(root, 'public/template.html'), 'utf8');
  const html = 'realbench.html';
  await writeFile(join(root, html), template.replace('<%= htmlWebpackPlugin.options.disableReactDevtools %>', ''));
  return {
    entry: project.entry, html,
    devArgs: current ? ['--spa'] : [],
    defines: { 'process.env.DEMO': '"true"', 'process.env.CLIENT_ID': '""', global: 'globalThis' },
    aliases: {
      '@': 'src/client', '@resources': 'src/resources',
      stream: 'node_modules/stream-browserify', path: 'node_modules/path-browserify',
    },
    adaptations: [
      'Use the local-storage demo (DEMO=true, empty CLIENT_ID), webpack aliases, globalThis for global and SPA fallback for /app.',
      'Remove the webpack-only React DevTools placeholder from the client template. Keep SCSS and enums intact.',
      ...(current ? ['Map stream and path to the browserify packages with explicit aliases. Keep the upstream tsconfig.'] : []),
    ],
    // webpack-cli 4.0.0 can report an uncaught build exception and still exit zero.
    original: {
      cmd: 'sh', args: ['-c', 'DEMO=true CLIENT_ID= npm run build --ignore-scripts && test -s dist/index.html'],
      outdir: 'dist',
    },
  };
}

export async function verify({ page, url }) {
  await page.goto(url);
  await page.getByRole('link', { name: 'View Demo' }).click();
  await page.getByTestId('note-list-item-0').waitFor();
  await page.getByTestId('sidebar-action-create-new-note').click();
  const title = page.getByTestId('note-title-0');
  await title.filter({ hasText: 'New note' }).waitFor();
  await page.locator('.CodeMirror textarea').pressSequentially('RealBench note');
  await title.filter({ hasText: 'RealBench note' }).waitFor();
  await page.getByTestId('note-search').fill('RealBench');
  await page.getByTestId('note-list-item-1').waitFor({ state: 'detached' });
  assert.equal((await title.innerText()).trim(), 'RealBench note');
}

export const edits = [{
  kind: 'leaf', file: 'src/client/components/LandingPage.tsx',
  from: 'A web-based notes app for developers.', to: 'A notes app for developers.',
  selector: '.landing-page .subtitle', expectedText: 'A notes app for developers.',
}];
