import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openOffline, setup } from '../p5-monkeytype-setup.mjs';
import { prepareP5Icons } from './svgr.mjs';

export const project = {
  id: 'p5',
  repo: 'processing/p5.js-web-editor',
  ref: '46853cadf2fcb4a7f47407e7e8c4f587ebf2ef13',
  entry: 'client/index.jsx',
  notes: 'LGPL-2.1, package-lock.json v2. Webpack builds the editor and two preview entries. ' +
    'The single-entry comparison covers the editor only. No API or separate sketch execution service. ' +
    'Only the version label has a visible edit probe. Frozen v0.5 and v0.6 cannot resolve the ' +
    '@babel/runtime export ./helpers/objectWithoutProperties (array of conditional targets).',
};

function install(options) {
  // The v2 lock names an SSH git dependency without a commit. Pin its public archive for npm ci.
  const url = 'https://codeload.github.com/catarak/loop-protect/tar.gz/2691548c37c7883e6d72f01ce1724de37b6f9692';
  const integrity = 'sha512-FZ6Djw8HuILOTOF7Q4v3Kjs1LaXZ7wunjiKqGbWAZrSHYGbZboVZrMNeY7FDjJe3wGWola5jl0bEin0u0EJ7KA==';
  const manifest = join(options.cwd, 'package.json');
  const lockfile = join(options.cwd, 'package-lock.json');
  const pkg = readFileSync(manifest, 'utf8');
  const lock = readFileSync(lockfile, 'utf8');
  const pinned = JSON.parse(lock);
  pinned.packages[''].dependencies['loop-protect'] = url;
  pinned.packages['node_modules/loop-protect'] = { version: '1.0.2', resolved: url, integrity };
  pinned.dependencies['loop-protect'] = { version: url, integrity };
  try {
    writeFileSync(manifest, pkg.replace('github:catarak/loop-protect', url));
    writeFileSync(lockfile, JSON.stringify(pinned));
    execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], options);
  } finally {
    writeFileSync(manifest, pkg);
    writeFileSync(lockfile, lock);
  }
}

export async function prepare({ root, current }) {
  const bin = setup(root, project, {
    sha256: '7cbe1abaa33dac19743681440e8f91b822d5fdc08dc310262d7d6f89f4d78c4c',
    node: '18.20.8', manager: 'npm@10.8.2', binary: 'node_modules/.bin/webpack', install,
  });
  const cmd = join(bin, 'node');
  const renderer = fileURLToPath(new URL('./render.cjs', import.meta.url));
  execFileSync(cmd, [renderer, 'template'], { cwd: root, stdio: 'inherit' });
  if (current) {
    const output = join(root, '.realbench-public');
    cpSync(join(root, 'public'), output, { recursive: true });
    cpSync(join(root, 'translations/locales'), join(output, 'locales'), { recursive: true });
  }
  return {
    entry: project.entry, html: 'realbench.html',
    publicDir: current ? '.realbench-public' : undefined,
    defines: current ? { global: 'globalThis' } : {},
    adaptations: [
      'Local Node 18.20.8 and npm 10.8.2 for setup and upstream only. Lifecycle scripts ignored.',
      'Pinned the floating loop-protect SSH dependency to public commit 2691548c37c7883e6d72f01ce1724de37b6f9692 for npm ci.',
      'Render the upstream Express view statically with local API and preview URLs. Webpack supplies its asset manifest; other tools supply the editor bundle.',
      ...(current ? ['Copy public files and locales as in webpack. Map global to globalThis.',
        await prepareP5Icons({ isolatedRoot: root })] : []),
    ],
    original: { cmd, args: [renderer, 'build'], outdir: 'dist/static' },
  };
}

const editor = '.editor-holder .cm-content';

export async function seedState({ page }) {
  const code = page.locator(editor);
  await code.waitFor();
  const consent = page.getByRole('button', { name: /allow essential/i });
  if (await consent.isVisible()) await consent.click();
  await code.click();
  await page.keyboard.press('ControlOrMeta+A');
  const state = 'let realbench = 42;';
  await page.keyboard.type(state);
  assert.equal(await code.textContent(), state);
  return state;
}

export async function checkState({ page, state }) {
  return (await page.locator(editor).textContent()) === state;
}

export async function verify({ page, url }) {
  await openOffline(page, url);
  await page.getByRole('button', { name: 'Play only visual sketch' }).waitFor();
  assert.match(await page.locator(editor).textContent(), /function setup\(/);
  await seedState({ page });
  await page.keyboard.press('Backspace');
  assert.equal(await page.locator(editor).textContent(), 'let realbench = 42');
}

export const edits = [{
  kind: 'leaf', file: 'client/modules/IDE/components/VersionIndicator.jsx',
  from: '`p5.js ${versionInfo.version}`', to: '`RealBench p5.js ${versionInfo.version}`',
  selector: '.toolbar button:has(+ .toolbar__preferences-button)', expectedText: 'RealBench p5.js 2.4.0',
}];
