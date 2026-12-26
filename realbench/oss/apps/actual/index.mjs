import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const web = 'packages/desktop-client';
const yarn = '.yarn/releases/yarn-4.19.0.cjs';

export const project = {
  id: 'actual',
  repo: 'actualbudget/actual',
  ref: '8d4ba921045d9cef9d54a93d5ed7c144ad462ae7',
  entry: `${web}/src/index.tsx`,
  notes: 'Actual Budget 26.12.0 (MIT, LICENSE.txt). The web workspace uses components, core, CRDT, Peggy and plugins-service. Its Vite build stages a SQLite worker, WASM, migrations and a PWA. Serve with COOP/COEP and use the upstream "playwright" user agent for local-only tests. No visible shared or entry label on the initial route.',
};

export async function prepare({ root }) {
  assert.ok(isAbsolute(root), 'Actual requires an absolute checkout path');
  await mkdir(root, { recursive: true });
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  const files = await readdir(root);
  if (!files.includes('.git')) {
    assert.equal(files.length, 0, 'Expected an empty directory or an Actual checkout');
    git('init', '--quiet');
  }
  if (!git('rev-list', '-1', '--all')) {
    git('-c', 'credential.helper=', 'fetch', '--depth=1', '--no-tags',
      `https://github.com/${project.repo}.git`, project.ref);
    git('checkout', '--quiet', '--detach', project.ref);
  }
  assert.equal(git('rev-parse', 'HEAD'), project.ref, 'Unexpected Actual revision');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Modified Actual sources');
  execFileSync(process.execPath, [yarn, 'install', '--immutable', '--mode=skip-build'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, YARN_ENABLE_TELEMETRY: '0' },
  });

  const html = 'realbench.html';
  const template = await readFile(join(root, web, 'index.html'), 'utf8');
  const script = '<script type="module" src="/src/index.tsx"></script>';
  assert.ok(template.includes(script), 'Expected the Actual Vite browser entry');
  await writeFile(join(root, html), template.replace(script, ''));
  return {
    entry: project.entry,
    html,
    defines: { global: 'globalThis' },
    aliases: {},
    adaptations: [
      'Install the pinned yarn.lock with bundled Yarn 4.19.0 and no lifecycle builds.',
      'Use the upstream E2E build flag --skip-translations to avoid a separate unpinned locale checkout.',
      'For standalone bundlers only, omit the Vite entry tag from a copy of the HTML and map global to globalThis. No replacement for Vite plugins, workers or generated assets.',
    ],
    original: { cmd: process.execPath, args: [yarn, 'build:browser', '--skip-translations'], outdir: `${web}/build` },
  };
}

export async function verify({ page, url }) {
  await page.goto(url);
  assert.ok(await page.evaluate(() => globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function'),
    'Actual browser setup requires a secure context and COOP/COEP headers for SQLite');
  await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
  await page.getByTestId('budget-table').waitFor();
  const month = await page.getByTestId('selected-budget-month').getAttribute('data-month');
  assert.match(month, /^\d{4}-\d{2}$/);
  const next = new Date(`${month}-01T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const waitForMonth = value =>
    page.locator(`[data-testid="selected-budget-month"][data-month="${value}"]`).waitFor();
  await page.getByTitle('Next month', { exact: true }).click();
  await waitForMonth(next.toISOString().slice(0, 7));
  await page.getByTitle('Previous month', { exact: true }).click();
  await waitForMonth(month);
}

export const edits = [{
  kind: 'leaf',
  file: `${web}/src/components/manager/WelcomeScreen.tsx`,
  from: '<Trans>Start budgeting</Trans>',
  to: '<Trans>Start budgeting now</Trans>',
  selector: '#root button:first-child:has(+ button + button)',
  expectedText: 'Start budgeting now',
}];

export async function seedState({ page }) {
  await page.getByRole('button', { name: 'Import my budget', exact: true }).click();
  const label = 'Import a file exported from Actual';
  await page.getByText(label, { exact: true }).waitFor();
  return label;
}

export async function checkState({ page, state }) {
  return page.getByText(state, { exact: true }).isVisible();
}
