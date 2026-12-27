import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const project = {
  id: 'svgomg',
  repo: 'jakearchibald/svgomg',
  ref: 'f925656d40a507c512bf95ee14ad16445a4ad3ed',
  entry: 'src/js/page/index.js',
  notes: 'MIT (LICENSE.md), package-lock.json (v2). Page-only comparison. A standalone page ' +
    'bundle lacks the Nunjucks DOM, Sass styles, fonts and three worker builds. The original builds the full site.',
};

const assets = [
  'js/svgo-worker.js', 'js/gzip-worker.js', 'js/prism-worker.js',
  'all.css', 'fonts/code-latin.woff2', 'fonts/code-latin-ext.woff2', 'fonts/code-vietnamese.woff2',
];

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

  const tasks = current ? ['css', 'html'] : ['css', 'html', 'copy', 'allJs'];
  execFileSync('node_modules/.bin/gulp', ['--series', ...tasks, '--dev'], { cwd: root });
  const html = 'realbench.html';
  const template = await readFile(join(root, 'build/index.html'), 'utf8');
  let page = template
    .replace('<script src="js/page.js" defer></script>', '')
    .replace(/\/\/ Delay analytics.*?\}\);/s, '')
    .replace(/<link rel="(?:manifest|apple-touch-icon|icon)"[^>]*>/g, '');
  assert.doesNotMatch(page, /js\/page\.js|google-analytics\.com|\{%/);
  if (current) {
    const veinArgs = ['svgo', 'gzip', 'prism'].flatMap(name =>
      ['--worker', `js/${name}-worker.js=src/js/${name}-worker/index.js`]);
    for (const name of ['head.css', 'all.css']) {
      const css = await readFile(join(root, 'build', name), 'utf8');
      if (name === 'head.css') {
        const inline = `<style>${css.trim()}</style>`;
        assert.ok(page.includes(inline), 'Expected the inline head stylesheet');
        page = page.replace(inline, '');
      }
      await writeFile(join(root, 'src', name), css.replace(/\/\*# sourceMappingURL=[^*]*\*\/\s*$/, ''));
      veinArgs.push('--css', `src/${name}`);
    }
    page = page.replace(/<link rel="preload"[^>]*href="(?:all\.css|fonts\/code-latin\.woff2)"[^>]*>/g, '');
    assert.doesNotMatch(page, /all\.css|fonts\/code-latin\.woff2|head\.css\.map/);
    await writeFile(join(root, html), page);
    return { entry: project.entry, html, veinArgs, adaptations: [
      'Gulp renders Nunjucks and compiles Sass only. Vein bundles the page, three workers, both stylesheets and local fonts.',
      'Remove the page tag, inline head CSS, old preloads, analytics, manifest and icons. Block service workers.',
    ] };
  }
  // Only historical comparisons use prebuilt workers and fonts for the page-only retry.
  const staticDir = 'realbench-static';
  await rm(join(root, staticDir), { recursive: true, force: true });
  for (const dir of ['js', 'fonts']) await mkdir(join(root, staticDir, dir), { recursive: true });
  for (const file of assets) await copyFile(join(root, 'build', file), join(root, staticDir, file));
  await writeFile(join(root, html), page);
  return {
    entry: project.entry, html, staticDir,
    adaptations: [
      'Page only. Outside timing, Gulp --dev renders Nunjucks with inline head.css, compiles all.css, ' +
        'copies fonts and builds the SVGO, gzip and Prism workers with Rollup. Discard its page and service worker.',
      'Remove the page script, analytics loader, manifest and icons from the rendered template. Block service workers.',
    ],
    original: { cmd: 'npm', args: ['run', 'build', '--ignore-scripts'], outdir: 'build' },
  };
}

export async function verify({ page, url }) {
  // Playwright's blocked register() resolves to undefined. Use the app's no-SW path instead.
  await page.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
  await page.route('https://www.google-analytics.com/analytics.js', route => route.fulfill({ status: 204 }));
  await page.goto(url);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">' +
    '<!--remove-me--><circle cx="20" cy="20" r="12" fill="#ff0000"/></svg>';
  await page.locator('.paste-input').fill(svg);
  await page.locator('.svg-frame[src^="data:image/svg+xml"]').waitFor();
  await page.locator('.results .diff').filter({ hasText: '%' }).waitFor();
  await page.locator('.view-toggler label').filter({ hasText: 'Markup' }).click();
  const code = page.locator('.code-output code');
  await code.filter({ hasText: '<circle' }).waitFor();
  const optimized = await code.textContent();
  assert.match(optimized, /r="12"/);
  assert.doesNotMatch(optimized, /remove-me/);
  assert.ok(optimized.length < svg.length);
}
