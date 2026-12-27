import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { preparePnpm } from './pnpm.mjs';
import { pwaArgs } from '../pwa.mjs';

export const project = {
  id: 'excalidraw',
  repo: 'excalidraw/excalidraw',
  ref: 'c2afe49b0c37eef1983e65fc6a4a15d873a1fd0c',
  entry: 'excalidraw-app/index.tsx',
  notes: 'MIT (LICENSE). Full drawing app workspace, pnpm-lock.yaml, pnpm 11.28.12. Upstream Docker build uses Vite with Sentry disabled.',
};

export async function prepare({ root, current }) {
  const html = preparePnpm(root, project, {
    archiveHash: 'c441e7daf39108e10935f2850b334584ee2b8938d881d884182ad193a56a8488',
    lockHash: 'f75e8c9576b006558f9d18a7e4210c25631c8131b4314e18d9e15cd87a967962',
    installDir: '.', appDir: 'excalidraw-app', script: 'index.tsx',
  });
  const aliases = { '@excalidraw/excalidraw': 'packages/excalidraw' };
  if (current) {
    const { ViteEjsPlugin } = createRequire(join(root, 'package.json'))('vite-plugin-ejs');
    const plugin = ViteEjsPlugin();
    plugin.configResolved({ root: join(root, 'excalidraw-app'), mode: 'development' });
    const file = join(root, html);
    const page = plugin.transformIndexHtml.handler(await readFile(file, 'utf8'));
    assert.doesNotMatch(page, /<%|scripts\.simpleanalyticscdn\.com/);
    await writeFile(file, page);
  }
  for (const pkg of ['common', 'element', 'fractional-indexing', 'history', 'laser-pointer', 'math', 'sloppy', 'utils']) {
    aliases[`@excalidraw/${pkg}`] = `packages/${pkg}/src`;
  }
  return {
    entry: project.entry, html, aliases: current ? {} : aliases,
    publicDir: current ? 'public' : undefined,
    veinArgs: current ? [...await pwaArgs(root, 'autoUpdate'), '--condition', 'excalidraw-source'] : [],
    defines: { 'import.meta.env.VITE_APP_DISABLE_SENTRY': '"true"' },
    adaptations: [
      'Frozen workspace install without lifecycle scripts. Source aliases mirror the excalidraw-source export condition.',
      current ? 'Use workspace source exports, the local EJS shell and public files in both modes. Generate the PWA client, not a service worker. Vein invokes Dart Sass.'
        : 'The benchmark HTML omits only the entry script. Only upstream Vite processes EJS, font placeholders, .env.production, Sass, public assets and virtual:pwa-register.',
      'The browser probe draws locally. It blocks external requests, including CDN fonts and analytics.',
    ],
    original: { cmd: 'npm', args: ['run', 'build:app:docker'], cwd: 'excalidraw-app', outdir: 'build' },
  };
}

const heading = '.welcome-screen-center__heading';
export const edits = [{
  kind: 'leaf', file: 'excalidraw-app/components/AppWelcomeScreen.tsx',
  from: '{t("welcomeScreen.app.center_heading")}', to: 'RealBench drawing',
  selector: heading, expectedText: 'RealBench drawing',
}, {
  kind: 'shared', file: 'packages/excalidraw/locales/en.json',
  from: 'Browser storage can be cleared unexpectedly.', to: 'RealBench storage',
  selector: heading, expectedText: 'RealBench storage',
}];

const search = '.command-palette-dialog input';
export async function seedState({ page }) {
  await page.keyboard.press('ControlOrMeta+/');
  await page.locator(search).fill('export');
  return page.locator(search).inputValue();
}

export async function checkState({ page, state }) {
  const input = page.locator(search);
  return await input.isVisible() && await input.inputValue() === state;
}

export async function verify({ page, url }) {
  const { origin } = new URL(url);
  await page.route(request => request.origin !== origin, route => route.abort('blockedbyclient'));
  await page.goto(url);
  await page.locator(heading).waitFor();
  const canvas = page.locator('canvas.excalidraw__canvas.interactive');
  const box = await canvas.boundingBox();
  assert.ok(box && box.width > 400 && box.height > 300, 'Expected a drawing surface');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.keyboard.press('r');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 120, y + 80, { steps: 8 });
  await page.mouse.up();
  const checkStroke = drawn => page.waitForFunction(expected => {
    const canvas = document.querySelector('canvas.excalidraw__canvas.static');
    const { width, height } = canvas;
    const pixels = canvas.getContext('2d').getImageData(width / 2 - 8, height / 2 - 8, 100, 16).data;
    const stroke = pixels.some((value, index) => index % 4 === 0 && value < 128 && pixels[index + 3] > 0);
    return stroke === expected;
  }, drawn);
  await checkStroke(true);
  await page.keyboard.press('ControlOrMeta+z');
  await checkStroke(false);
}
