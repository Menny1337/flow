import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openOffline, setup } from '../p5-monkeytype-setup.mjs';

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

export async function prepare({ root }) {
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
    adaptations: [
      'Local Node 24.22.1 and pnpm 11.21.0 for the frozen frontend workspace install, scripts ignored. Upstream npm run build uses local Node 24.',
      'Use upstream CI Firebase example files and the public reCAPTCHA site key from SELF_HOSTING.md. No service credentials. Vite uses its unknown-hash archive fallback.',
      'Remove only the entry script from the HTML template for single-entry tools. No emulation of Vite plugins or Solid transforms.',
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
