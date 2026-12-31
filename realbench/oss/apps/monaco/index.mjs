import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const project = {
  id: 'monaco',
  repo: 'microsoft/monaco-editor',
  ref: '404545bded1df6ffa41ea0af4e8ddb219018c6c1',
  entry: 'main.js',
  flowBuildOnly: true,
  notes: 'MIT (LICENSE). npm monaco-editor@0.52.2, package-lock.json v3. Local JSON editor host.',
};

export async function prepare({ root }) {
  const html = 'index.html';
  for (const file of ['package.json', 'package-lock.json', project.entry, html]) {
    await copyFile(join(import.meta.dirname, file), join(root, file));
  }
  const ready = join(root, 'node_modules', `.realbench-${project.ref}`);
  if (!existsSync(ready)) {
    execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: root });
    await writeFile(ready, '');
  }
  const vs = 'node_modules/monaco-editor/esm/vs';
  const flowArgs = [
    '--worker', `editor.worker.js=${vs}/editor/editor.worker.js`,
    '--worker', `json.worker.js=${vs}/language/json/json.worker.js`,
  ];
  return {
    html, flowArgs, productionFlowArgs: [...flowArgs, '--sourcemap'],
    adaptations: ['Use a local host for the ESM editor and its editor and JSON workers.'],
  };
}

export async function verify({ page, url, mode, files }) {
  if (mode === 'production') {
    const sources = {
      'bundle.js': 'editor/editor.api.js',
      'bundle.css': 'base/browser/ui/codicons/codicon/codicon.css',
      'editor.worker.js': 'editor/editor.worker.js',
      'json.worker.js': 'language/json/json.worker.js',
    };
    for (const [name, path] of Object.entries(sources)) {
      const bytes = files.get(`${name}.map`);
      assert.ok(bytes, `Missing source map for ${name}`);
      const map = JSON.parse(bytes);
      assert.equal(map.version, 3);
      assert.ok(map.mappings && map.sources.some(source => source.endsWith(`monaco-editor/esm/vs/${path}`)),
        `Expected ${path} in the source map for ${name}`);
    }
  }
  await page.goto(url);
  const editor = page.locator('#root .monaco-editor');
  await editor.waitFor();
  assert.equal(await editor.evaluate(node => getComputedStyle(node).position), 'relative');
  await page.getByText('Invalid JSON', { exact: true }).waitFor();
  assert.ok(await page.evaluate(async () => (await document.fonts.load('16px codicon')).length),
    'Expected the Monaco Codicon font');
  const input = editor.locator('textarea.inputarea');
  await input.focus();
  await input.press('End');
  await input.press('ArrowLeft');
  await input.press('1');
  await editor.locator('.view-line').filter({ hasText: '{"count":1}' }).waitFor();
  await page.getByText('Valid JSON', { exact: true }).waitFor();
  await page.locator('#root[data-editor-ready][data-json-ready]').waitFor();
  for (const name of ['editor.worker.js', 'json.worker.js']) {
    assert.ok(page.workers().some(worker => worker.url() === new URL(name, url).href),
      `Expected a local Monaco worker: ${name}`);
  }
}
