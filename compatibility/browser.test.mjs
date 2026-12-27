import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const cli = resolve(import.meta.dirname, '../build/vein');
const env = { PATH: '' };
const work = mkdtempSync(join(tmpdir(), 'vein-compat-'));
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome' }); });
after(async () => { await browser?.close(); });
after(() => rmSync(work, { recursive: true, force: true }));

function build(entry, out, mode, flags) {
  const args = ['build', entry, '--outdir', out, ...flags];
  if (mode === 'minified') args.push('--minify');
  execFileSync(cli, args, { env, timeout: 30_000 });
  const files = new Map(readdirSync(out).map(name => [name, readFileSync(join(out, name))]));
  assert.ok(files.has('index.html') && files.has('bundle.js'), 'Missing HTML or JavaScript entry');
  if (flags.includes('--jsx=solid')) {
    assert.ok(!files.get('bundle.js').includes('react/jsx-runtime'), 'Unexpected React runtime');
  } else {
    assert.equal(files.get('bundle.js').includes('react-dom-client.development.js'), mode === 'default',
      'Unexpected React DOM build');
  }
  return files;
}

async function startDev(t, entry, out, flags = []) {
  const child = spawn(cli, ['dev', entry, '--outdir', out, '--port', '0', ...flags], {
    env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000, killSignal: 'SIGKILL',
  });
  const ready = Promise.withResolvers();
  let stdout = '';
  child.stdout.on('data', data => {
    stdout += data;
    const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
    if (match) ready.resolve(new URL(match[0]).origin);
  });
  child.once('error', ready.reject);
  child.once('exit', (code, signal) => {
    ready.reject(new Error(`vein dev exited (${code}/${signal}): ${stdout}`));
  });
  t.after(async () => {
    if (!child.pid) return;
    assert.ok(child.exitCode === null && child.signalCode === null,
      `vein dev stopped early (${child.exitCode}/${child.signalCode}): ${stdout}`);
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const [code, signal] = await exited;
    assert.ok(code === 0 || signal === 'SIGTERM', `vein dev exited (${code}/${signal})`);
  });
  const origin = await ready.promise;
  const response = await fetch(`${origin}/__vein`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.error, null);
  return origin;
}

for (const mode of ['minified', 'dev']) {
  test(`shared worker ports, package worker URLs and self-loading chunks / ${mode}`, async t => {
    const dir = join(work, `workers-${mode}`);
    const entry = join(dir, 'page.js');
    const out = join(dir, 'out');
    mkdirSync(dir);
    writeFileSync(entry, `
      import Coordinator from './shared-browser-server.ts?sharedworker';
      import packageUrl from 'maps/dist/job.mjs?worker&url';
      const url = new URL('./browser-server.js', import.meta.url);
      const direct = new Worker(url);
      const packaged = new Worker(packageUrl, { type: 'module' });
      globalThis.fallback = () => import('./support.js');
      async function lazyWorker() {
        const { workerUrl } = await import('./lazy.js');
        const worker = new Worker(workerUrl, { type: 'module' });
        return [import.meta.url, workerUrl, await request(worker)];
      }
      const a = new Coordinator({ name: 'actual-backend' });
      const b = new Coordinator({ name: 'actual-backend' });
      function request(port) {
        return new Promise(resolve => {
          port.onmessage = event => resolve(event.data);
          port.postMessage(21);
        });
      }
      Promise.all([request(a.port), request(b.port), request(direct), request(packaged), lazyWorker()]).then(values => {
        document.body.textContent = JSON.stringify([a instanceof SharedWorker, url instanceof URL, ...values]);
      });
    `);
    writeFileSync(join(dir, 'shared-browser-server.ts'), `
      import { twice } from './math';
      let count = 0;
      self.onconnect = event => {
        const port = event.ports[0];
        port.onmessage = msg => port.postMessage([self.name, ++count, twice(msg.data)]);
      };
    `);
    writeFileSync(join(dir, 'math.ts'), 'export function twice(n: number) { return n * 2; }');
    writeFileSync(join(dir, 'browser-server.js'), 'self.onmessage = msg => self.postMessage(msg.data + 1);');
    const pkg = join(dir, 'node_modules/maps');
    mkdirSync(join(pkg, 'src'), { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ exports: { './dist/*': './src/*' } }));
    writeFileSync(join(pkg, 'src/math.ts'), 'export const add = (n: number) => n + 3;');
    writeFileSync(join(pkg, 'src/job.mjs'), `
      import { add } from './math';
      self.onmessage = msg => self.postMessage([add(msg.data), import.meta.url === location.href]);
    `);
    writeFileSync(join(dir, 'support.js'), 'export const triple = n => n * 3;');
    writeFileSync(join(dir, 'lazy.js'), `
      import { triple } from './support.js';
      export const workerUrl = import.meta.url;
      if (typeof window === 'undefined') {
        self.onmessage = msg => self.postMessage([triple(msg.data), workerUrl]);
      }
    `);
    let origin;
    if (mode === 'dev') {
      origin = await startDev(t, entry, out);
    } else {
      execFileSync(cli, ['build', entry, '--minify', '--hash', '--outdir', out], { env, timeout: 30_000 });
      const files = new Map(readdirSync(out).map(name => [name, readFileSync(join(out, name))]));
      const server = createServer((req, res) => {
        const file = req.url.slice(1) || 'index.html';
        if (!files.has(file)) return res.writeHead(404).end();
        res.setHeader('Content-Type', file === 'index.html' ? 'text/html' : 'text/javascript');
        res.end(files.get(file));
      }).listen(0, '127.0.0.1');
      t.after(() => server.close());
      await once(server, 'listening');
      origin = `http://127.0.0.1:${server.address().port}`;
    }
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(origin);
    await page.waitForFunction(() => document.body.textContent.includes('actual-backend'), null, { timeout: 5000 });
    const [shared, url, a, b, direct, packaged, lazy] = JSON.parse(await page.locator('body').textContent());
    assert.deepEqual([shared, url, direct], [true, true, 22]);
    assert.deepEqual([a, b].sort(), [['actual-backend', 1, 42], ['actual-backend', 2, 42]]);
    assert.deepEqual(packaged, [24, true]);
    const [entryUrl, workerUrl, reply] = lazy;
    assert.match(new URL(entryUrl).pathname, /^\/bundle(\.[a-f0-9]{8})?\.js$/);
    assert.match(new URL(workerUrl).pathname, /^\/chunk-lazy(\.[a-f0-9]{8})?\.js$/);
    assert.deepEqual(reply, [63, workerUrl]);
  });
}

async function board(page, chunks) {
  await page.getByText('2 open tasks', { exact: true }).waitFor();
  assert.deepEqual(chunks, [], 'Details must not load on the board');
  await page.getByRole('link', { name: 'Book delivery' }).click();
  await page.getByRole('heading', { name: 'Book delivery' }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/tasks/24');
  assert.deepEqual(chunks, ['/chunk-details.js']);
  await page.getByRole('button', { name: 'Complete' }).click();
  await page.getByRole('button', { name: 'Reopen' }).waitFor();
  await page.goBack();
  await page.getByText('1 open task', { exact: true }).waitFor();
  await page.getByRole('listitem').filter({ hasText: 'Book delivery' }).getByText('Complete').waitFor();
  await page.getByRole('link', { name: 'Order plants' }).click();
  await page.getByRole('heading', { name: 'Order plants' }).waitFor();
  await page.getByRole('button', { name: 'Complete' }).click();
  await page.getByRole('link', { name: 'All tasks' }).click();
  await page.getByText('0 open tasks', { exact: true }).waitFor();
  assert.deepEqual(chunks, ['/chunk-details.js'], 'Reuse the loaded details module');
}

async function booking(page) {
  const reserve = page.getByRole('button', { name: 'Reserve' });
  await reserve.click();
  await page.getByRole('alert').filter({ hasText: 'Enter a name' }).waitFor();
  await page.getByLabel('Name').fill('  Taylor  ');
  await page.getByLabel('Seats').fill('7');
  await reserve.click();
  await page.getByText('Choose up to six seats', { exact: true }).waitFor();
  await page.getByLabel('Seats').fill('4');
  await reserve.click();
  await page.getByText('Taylor: 4 seats, $80', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'New reservation' }).click();
  await page.getByLabel('Name').fill('Sam');
  await reserve.click();
  await page.getByText('Sam: 2 seats, $50', { exact: true }).waitFor();
}

async function catalog(page) {
  const trigger = page.getByRole('button', { name: 'Night photography' });
  const dialog = page.getByRole('dialog', { name: 'Night photography' });
  const add = dialog.getByRole('button', { name: 'Add to schedule' });
  const focused = page.locator(':focus');
  await trigger.click();
  await dialog.getByText('Studio at 14:30', { exact: true }).waitFor();
  assert.equal(await dialog.evaluate(el => el.closest('#root') === null), true, 'Expected a portal');
  await add.and(focused).waitFor();
  await page.locator('.backdrop').click({ position: { x: 10, y: 10 } });
  await trigger.and(focused).waitFor();
  await trigger.click();
  await add.and(focused).waitFor();
  await page.keyboard.press('Escape');
  await trigger.and(focused).waitFor();
  const items = page.getByRole('listitem');
  assert.equal(await items.count(), 0);
  await page.keyboard.press('Enter');
  await add.click();
  await trigger.and(focused).waitFor();
  assert.deepEqual(await items.allTextContents(), ['Night photography']);
  await trigger.click();
  await dialog.getByRole('button', { name: 'Remove from schedule' }).click();
  await trigger.and(focused).waitFor();
  assert.equal(await items.count(), 0);
}

async function imports(page, chunks, mode) {
  const result = page.getByText('Result: 42', { exact: true });
  assert.equal(await result.getAttribute('data-hot'), mode === 'dev' ? 'function' : 'undefined');
  assert.deepEqual(chunks, [], 'The browser must resolve both imports without Vein chunks');
}

async function solid(page) {
  const input = page.getByRole('textbox');
  await input.fill('ab');
  assert.equal(await input.getAttribute('title'), '2 letters');
  assert.equal(await page.locator('output').textContent(), 'Typed: ab');
  assert.deepEqual(await page.getByRole('listitem').allTextContents(), ['a', 'b']);
  assert.equal(await page.locator('circle').evaluate(el => el instanceof SVGElement && el.r.baseVal.value), 2);
  const reset = page.getByRole('button', { name: 'Reset' });
  assert.equal(await reset.getAttribute('data-refs'), '1');
  await reset.click();
  assert.equal(await input.inputValue(), '');
  assert.equal(await input.evaluate(el => el === document.activeElement), true);
  assert.equal(await page.locator('output').count(), 0);
  assert.equal(await page.getByRole('listitem').count(), 0);
}

test('Solid refresh updates live text without rerunning setup and reloads for stale owners or new markup', async t => {
  const dir = join(work, 'solid-refresh');
  mkdirSync(dir);
  symlinkSync(join(import.meta.dirname, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const entry = join(dir, 'main.tsx');
  const label = join(dir, 'label.tsx');
  const edit = (text, tag = 'span') => writeFileSync(label, `
    import { createSignal, onCleanup } from 'solid-js';
    export function Label() {
      window.starts++;
      onCleanup(() => window.stops++);
      const [count, set] = createSignal(0);
      return <button onClick={() => set(count() + 1)}><${tag}>${text}</${tag}>: {count()}</button>;
    }`);
  edit('One');
  writeFileSync(entry, `
    import { render } from 'solid-js/web';
    import { Label } from './label';
    window.starts = window.stops = 0;
    window.mount = () => render(() => <Label/>, document.getElementById('root'));
    window.dispose = window.mount();
    window.second = window.mount();`);
  const origin = await startDev(t, entry, join(dir, 'out'), ['--jsx=solid']);
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByText('One: 0').first().click();
  await page.evaluate(() => { window.marker = true; });
  edit('Two &amp; three');
  await page.getByText('Two & three: 1').waitFor();
  await page.getByText('Two & three: 0').waitFor();
  assert.deepEqual(await page.evaluate(() => [window.marker, window.starts, window.stops]), [true, 2, 0]);
  await page.evaluate(() => { window.dispose(); window.second(); window.dispose = window.mount(); });
  await page.getByText('Two & three: 0').waitFor();
  assert.deepEqual(await page.evaluate(() => [window.starts, window.stops]), [3, 2]);
  await page.evaluate(() => window.dispose());
  edit('Three');
  await page.getByText('Three: 0').first().waitFor();
  assert.equal(await page.evaluate(() => window.marker), undefined);
  await page.evaluate(() => { window.marker = true; });
  edit('Four', 'strong');
  await page.locator('strong').first().waitFor();
  assert.equal(await page.evaluate(() => window.marker), undefined);
  assert.deepEqual(errors, []);
});

for (const [app, interact] of Object.entries({ board, booking, catalog, imports, solid })) {
  for (const mode of ['default', 'minified', 'dev']) {
    test(`${app} / ${mode}`, async t => {
      const entry = join(import.meta.dirname, app, 'main.tsx');
      const out = join(work, `${app}-${mode}`);
      const flags = app === 'solid' ? ['--jsx=solid'] : [];
      const files = mode === 'dev' ? null : build(entry, out, mode, flags);
      const origin = files ? 'http://localhost' : await startDev(t, entry, out, flags);
      const page = await browser.newPage({ serviceWorkers: 'block' });
      page.setDefaultTimeout(5_000);
      const errors = [];
      const chunks = [];
      page.on('pageerror', error => errors.push(error.stack || error.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('response', res => { if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`); });
      page.on('requestfailed', req => errors.push(`${req.failure().errorText} ${req.url()}`));
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        const name = url.pathname.slice(1) || 'index.html';
        if (url.origin !== origin || (files && !files.has(name))) {
          errors.push(`Unexpected request: ${url.href}`);
          return route.abort();
        }
        if (name.startsWith('chunk-')) chunks.push(url.pathname);
        if (!files) return route.continue();
        return route.fulfill({
          body: files.get(name), contentType: name === 'index.html' ? 'text/html' : 'text/javascript',
        });
      });
      try {
        await page.goto(origin);
        await interact(page, chunks, mode);
        assert.equal(errors.length, 0, 'Browser errors');
      } finally {
        if (errors.length) t.diagnostic(errors.join('\n'));
        await page.close();
      }
    });
  }
}
