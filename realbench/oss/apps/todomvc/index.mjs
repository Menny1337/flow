import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const cwd = 'examples/react';
export const project = {
  id: 'todomvc',
  repo: 'tastejs/todomvc',
  ref: 'ff43b02e59dfa604386bb382034b2cd07c2bcd8a',
  entry: `${cwd}/src/index.js`,
  notes: 'MIT (license.md). React example, examples/react/package-lock.json (v3). ' +
    'Webpack loads JSX in .js. Only the adapted lane uses a byte-identical index.jsx copy.',
};

export async function prepare({ root, current }) {
  const app = join(root, cwd);
  const ready = join(app, 'node_modules', `.realbench-${project.ref}`);
  if (!existsSync(ready)) {
    await mkdir(root, { recursive: true });
    const archive = execFileSync('curl', ['-qfsSL', '--retry', '2',
      `https://codeload.github.com/${project.repo}/tar.gz/${project.ref}`], { maxBuffer: 32 << 20 });
    const prefix = `todomvc-${project.ref}`;
    execFileSync('tar', ['-xzf', '-', '--strip-components=1', '--exclude=dist',
      `${prefix}/license.md`, `${prefix}/${cwd}`], { cwd: root, input: archive });
    execFileSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: app });
    await writeFile(ready, '');
  }

  const adaptedEntry = current ? undefined : `${cwd}/src/index.jsx`;
  if (adaptedEntry) await copyFile(join(root, project.entry), join(root, adaptedEntry));
  const template = await readFile(join(app, 'public/index.html'), 'utf8');
  const html = `${cwd}/realbench.html`;
  await writeFile(join(root, html), template.replace('<script src="./base.js"></script>', ''));
  return {
    entry: project.entry, adaptedEntry, html,
    flowArgs: current ? ['--loader:.js=jsx'] : [],
    adaptations: ['Omit the optional TodoMVC site sidebar (base.js) from the client template.'],
    original: { cmd: 'npm', args: ['run', 'build', '--ignore-scripts'], cwd, outdir: 'dist' },
  };
}

export async function verify({ page, url }) {
  // The upstream webpack site includes base.js but not the parent site's sidebar data.
  await page.route(new URL('learn.json', url).href, route => route.fulfill({ status: 204 }));
  await page.goto(url);
  const input = page.getByLabel('New Todo Input');
  for (const title of ['Read notes', 'Send reply']) {
    await input.fill(title);
    await input.press('Enter');
  }
  const labels = page.getByTestId('todo-item-label');
  await page.getByText('Send reply', { exact: true }).waitFor();
  assert.deepEqual(await labels.allTextContents(), ['Read notes', 'Send reply']);
  await page.getByTestId('todo-item-toggle').first().check();
  await page.getByRole('link', { name: 'Active' }).click();
  await page.getByText('Read notes', { exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(await labels.allTextContents(), ['Send reply']);
  await page.getByRole('link', { name: 'Completed' }).click();
  await page.getByText('Read notes', { exact: true }).waitFor();
  assert.deepEqual(await labels.allTextContents(), ['Read notes']);
  await page.getByRole('button', { name: 'Clear completed' }).click();
  await labels.first().waitFor({ state: 'detached' });
  await page.getByRole('link', { name: 'All', exact: true }).click();
  await labels.first().waitFor();
  assert.deepEqual(await labels.allTextContents(), ['Send reply']);
}

export const edits = [{
  kind: 'leaf', file: `${cwd}/src/todo/components/header.jsx`,
  from: '<h1>todos</h1>', to: '<h1>tasks</h1>', selector: '#root h1', expectedText: 'tasks',
}, {
  kind: 'shared', file: `${cwd}/src/todo/components/input.jsx`,
  from: 'return (', to: 'return (field => <>{field}<span>Shared field</span></>)(',
  selector: '#root header', expectedText: 'Shared field',
}, {
  kind: 'entry', file: project.entry,
  from: '</Routes>', to: '</Routes><span>Entry update</span>',
  selector: '#root', expectedText: 'Entry update',
}];

export async function seedState({ page }) {
  const draft = 'Unsubmitted draft';
  await page.getByLabel('New Todo Input').fill(draft);
  return draft;
}

export async function checkState({ page, state }) {
  return await page.getByLabel('New Todo Input').inputValue() === state;
}
