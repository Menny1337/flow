import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openOffline, setup } from '../p5-monkeytype-setup.mjs';
import { prepareMonkeytypeCss } from './css.mjs';

export const project = {
  id: 'monkeytype',
  repo: 'monkeytypegame/monkeytype',
  ref: 'b03a2876651ae88743037329418e94128a29a317',
  entry: 'frontend/src/ts/index.tsx',
  notes: 'GPL-3.0, pnpm-lock.yaml v9. Solid frontend. Upstream Vite also builds secondary pages, ' +
    'generates virtual modules, processes styles and copies static languages. Offline typing only: ' +
    'auth and server configuration report errors. Only the logo has a visible edit probe. ' +
    'Frozen v0.5 and v0.6 request react/jsx-runtime instead of compiling Solid JSX.',
};

function prepareWorkspace(root, bin, publicSiteKey) {
  const env = { HOME: process.env.HOME, PATH: `${bin}:${process.env.PATH}`,
    pnpm_config_verify_deps_before_run: 'false', TZ: 'UTC', RECAPTCHA_SITE_KEY: publicSiteKey.slice('RECAPTCHA_SITE_KEY='.length) };
  const stamp = join(root, '.realbench-tools', `built-${project.ref}`);
  if (!existsSync(stamp) || !existsSync(join(root, 'packages/util/dist/zod.mjs'))) {
    execFileSync('pnpm', ['--filter', '@monkeytype/frontend^...', 'run', 'build'], { cwd: root, env, stdio: 'inherit' });
    writeFileSync(stamp, '');
  }
  execFileSync('node_modules/.bin/tsx', ['-e', `
    import { writeFileSync } from 'node:fs';
    import { envConfig } from './vite-plugins/env-config.ts';
    import { languageHashes } from './vite-plugins/language-hashes.ts';
    for (const mode of ['development', 'production']) {
      const isDevelopment = mode === 'development';
      const date = new Date().toISOString().slice(0, 16).replace('T', '_').replace(/[-:]/g, '.');
      const clientVersion = isDevelopment ? 'DEVELOPMENT_CLIENT' : date + '_unknown-hash';
      for (const [name, plugin] of [
        ['env-config', envConfig({ isDevelopment, clientVersion, env: process.env })],
        ['language-hashes', languageHashes({ skip: isDevelopment })],
      ]) {
        const source = plugin.load(plugin.resolveId('virtual:' + name));
        writeFileSync('realbench-' + mode + '-' + name + '.js', source);
      }
    }
  `], { cwd: join(root, 'frontend'), env, stdio: 'inherit' });
  const args = mode => ['--jsx=solid', ...['env-config', 'language-hashes'].flatMap(name =>
    ['--virtual', `virtual:${name}=frontend/realbench-${mode}-${name}.js`])];
  return { veinArgs: args('development'), productionVeinArgs: args('production'), publicDir: 'frontend/static' };
}

export async function prepare({ root, current }) {
  const bin = setup(root, project, {
    sha256: 'c979fbae3291789c657279075f45d302bdf7293ad51408cf2a87de336a918a94',
    node: '24.22.1', manager: 'pnpm@11.21.0', binary: 'frontend/node_modules/.bin/vite',
    install(options) {
      execFileSync('pnpm', ['--filter', '@monkeytype/frontend...', 'install', '--frozen-lockfile',
        '--ignore-scripts'], options);
    },
  });
  const constants = join(root, 'frontend/src/ts/constants');
  for (const name of ['firebase-config.ts', 'firebase-config-live.ts']) {
    copyFileSync(join(constants, 'firebase-config-example.ts'), join(constants, name));
  }
  const docs = readFileSync(join(root, 'docs/SELF_HOSTING.md'), 'utf8');
  const [publicSiteKey] = docs.match(/^RECAPTCHA_SITE_KEY=\S+$/m);
  const html = readFileSync(join(root, 'frontend/src/index.html'), 'utf8');
  writeFileSync(join(root, 'frontend/src/realbench.html'),
    html.replace('<script type="module" src="ts/index.tsx"></script>', ''));
  return {
    entry: project.entry, html: 'frontend/src/realbench.html',
    ...(current && prepareWorkspace(root, bin, publicSiteKey)),
    adaptations: [
      'Local Node 24.22.1 and pnpm 11.21.0 for the frozen frontend workspace install, scripts ignored. Upstream npm run build uses local Node 24.',
      'Use upstream CI Firebase example files and the public reCAPTCHA site key from SELF_HOSTING.md. No service credentials. Vite uses its unknown-hash archive fallback.',
      current ? 'Build workspace dependencies, run the original environment and language plugins for each mode, and serve frontend/static. Vein compiles Solid JSX.'
        : 'Remove only the entry script from the HTML template for single-entry tools. No emulation of Vite plugins or Solid transforms.',
      ...(current ? [await prepareMonkeytypeCss(root)] : []),
    ],
    original: {
      cmd: 'env', args: ['-i', `HOME=${process.env.HOME}`, `PATH=${bin}:${process.env.PATH}`, `GIT_CEILING_DIRECTORIES=${root}`,
        publicSiteKey, 'npm', 'run', 'build'], cwd: 'frontend', outdir: 'dist',
    },
  };
}

const word = '[data-ui-element="words"] [data-ui-element="word"]';
const first = `${word}[data-wordindex="0"]`;

export async function seedState({ page }) {
  await page.locator(`${first}[data-ui-active]`).waitFor();
  const consent = page.getByRole('button', { name: 'reject non-essential' });
  if (await consent.isVisible()) {
    await consent.click();
    await consent.waitFor({ state: 'hidden' });
  }
  const state = await page.locator(first).textContent();
  assert.match(state, /^[a-z]+$/i);
  await page.locator(first).click();
  await page.locator('#wordsInput:focus').waitFor({ state: 'attached' });
  await page.keyboard.type(`${state} `);
  await page.locator(`${word}[data-wordindex="1"][data-ui-active]`).waitFor();
  assert.ok(await checkState({ page, state }));
  return state;
}

export async function checkState({ page, state }) {
  const typed = page.locator(`${first}[data-ui-state="typed"]`);
  return await typed.isVisible() && await typed.textContent() === state;
}

export async function verify({ page, url }) {
  await openOffline(page, url);
  const typed = await seedState({ page });
  assert.equal(await page.locator(`${first} [data-ui-state="correct"]`).count(), typed.length);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.locator(`${first}[data-ui-active][data-ui-state="untyped"]`).waitFor();
}

export const edits = [{
  kind: 'leaf', file: 'frontend/src/ts/components/layout/header/Logo.tsx',
  from: '          monkeytype\n', to: '          monkeytype realbench\n',
  selector: '[data-ui-element="logoText"]', expectedText: 'monkeytype realbench',
}];
