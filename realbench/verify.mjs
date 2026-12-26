import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { extname } from 'node:path';

const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const origin = 'http://localhost';

export async function verify(outputs) {
  const { chromium } = await import(homedir() + '/.local/lib/node_modules/playwright/index.mjs');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const { tool, mode, files } of outputs) {
      console.log('Checking', mode ? `${tool} (${mode})` : tool, 'in Chrome');
      const page = await browser.newPage();
      // Exercise both copy actions without writing to the user's clipboard.
      await page.addInitScript(() => {
        navigator.clipboard.writeText = async text => { window.copied = text; };
      });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      const css = Object.keys(files).filter(name => name.endsWith('.css'));
      assert.equal(css.length, 1);
      const html = files['index.html'] ?? `<!doctype html><meta charset="utf-8">
        <link rel="stylesheet" href="${css[0]}"><div id="root"></div><script src="bundle.js"></script>`;
      // Only the current build's bytes are reachable. Never serve from the source tree.
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        const file = url.pathname.slice(1);
        if (url.origin !== origin || (file && !Object.hasOwn(files, file))) {
          errors.push('Unexpected request ' + url.href);
          return route.abort();
        }
        return route.fulfill(file ? { body: files[file], contentType: types[extname(file)] }
          : { body: html, contentType: 'text/html' });
      });
      await page.goto(origin);
      const heading = name => page.getByRole('heading', { name }).waitFor();
      const click = name => page.getByRole('button', { name, exact: true }).click();
      await heading('Apricot Coast');
      assert.equal(await page.locator('.swatches').evaluate(el => getComputedStyle(el).display), 'grid');
      assert.equal(await page.locator('.swatch').count(), 5);
      assert.equal(await page.locator('.landscape ellipse').count(), 24);
      assert.ok(await page.locator('.brand img').evaluate(async img => {
        await img.decode();
        return img.naturalWidth > 0 && img.width === 38 && img.src.startsWith(location.origin + '/');
      }));
      await click('Next palette');
      await heading('Alpine Mist');
      await click('Previous palette');
      await heading('Apricot Coast');
      await page.getByLabel('Edit color 1').fill('#112233');
      const sun = page.locator('.landscape circle');
      assert.equal(await sun.getAttribute('fill'), '#112233');
      await click('Reset');
      assert.equal(await sun.getAttribute('fill'), '#FFF0BE');
      await click('Copy #FFF0BE');
      assert.equal(await page.evaluate(() => window.copied), '#FFF0BE');
      await click('Copy CSS');
      assert.match(await page.evaluate(() => window.copied), /--color-1: #FFF0BE;/);
      const download = page.waitForEvent('download');
      await click('Download SVG');
      assert.equal((await download).suggestedFilename(), 'apricot-coast.svg');
      assert.deepEqual(errors, []);
      await page.close();
    }
    return browser.version();
  } finally {
    await browser.close();
  }
}
