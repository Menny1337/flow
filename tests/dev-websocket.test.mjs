import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import test from 'node:test';
import { makeProject } from './project.mjs';

const key = 'dGhlIHNhbXBsZSBub25jZQ==';

function queue() {
  const values = [];
  const waiters = [];
  let closed;
  function push(value) {
    const index = waiters.findIndex(waiter => waiter.predicate(value));
    if (index === -1) values.push(value);
    else waiters.splice(index, 1)[0].resolve(value);
  }
  function fail(error) {
    closed = error;
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  }
  async function next(predicate = () => true, timeout = 8000) {
    const index = values.findIndex(predicate);
    if (index !== -1) return values.splice(index, 1)[0];
    if (closed) throw closed;
    const waiter = { predicate, ...Promise.withResolvers() };
    waiters.push(waiter);
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      waiter.reject(new Error(`Timed out waiting for a WebSocket message (${values.length} queued)`));
    }, timeout);
    try {
      return await waiter.promise;
    } finally {
      clearTimeout(timer);
    }
  }
  return { push, fail, next };
}

function openWebSocket(t, url, protocol) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + 'ws', protocol);
  const messages = queue();
  const opened = once(socket, 'open');
  socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
  socket.addEventListener('close', () => messages.fail(new Error('WebSocket closed')));
  socket.addEventListener('error', () => messages.fail(new Error('WebSocket failed')));
  t.after(() => {
    if (socket.readyState === WebSocket.OPEN) socket.close();
    else if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', () => socket.close(), { once: true });
  });
  return {
    socket, opened,
    next: (type, event) => messages.next(message => message.type === type && (!event || message.event === event)),
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
}

function clientFrame(opcode, payload = Buffer.alloc(0), { fin = true, masked = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(data.length < 126 ? 2 : 4);
  header[0] = (fin ? 128 : 0) | opcode;
  header[1] = (masked ? 128 : 0) | (data.length < 126 ? data.length : 126);
  if (data.length >= 126) header.writeUInt16BE(data.length, 2);
  if (!masked) return Buffer.concat([header, data]);
  const mask = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([header, mask, Buffer.from(data.map((byte, index) => byte ^ mask[index % 4]))]);
}

function rawSocket(t, url) {
  const socket = connect(new URL(url).port, '127.0.0.1');
  const frames = queue();
  const headers = Promise.withResolvers();
  let pending = Buffer.alloc(0);
  let status;
  let received = false;
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    if (!received) {
      const end = pending.indexOf('\r\n\r\n');
      if (end === -1) return;
      const raw = pending.subarray(0, end).toString();
      pending = pending.subarray(end + 4);
      const [line, ...fields] = raw.split('\r\n');
      status = Number(line.split(' ')[1]);
      const parsed = Object.fromEntries(fields.map(field => {
        const colon = field.indexOf(':');
        return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()];
      }));
      received = true;
      headers.resolve({ line, status, headers: parsed });
    }
    if (status !== 101) return;
    while (pending.length >= 2) {
      const first = pending[0];
      const second = pending[1];
      assert.equal(second & 128, 0, 'server frames must not be masked');
      let length = second & 127;
      let offset = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        offset = 10;
      }
      if (pending.length < offset + length) return;
      frames.push({ opcode: first & 15, fin: !!(first & 128), payload: pending.subarray(offset, offset + length) });
      pending = pending.subarray(offset + length);
    }
  });
  socket.on('error', error => { headers.reject(error); frames.fail(error); });
  socket.on('close', () => {
    if (!received) headers.reject(new Error('Connection closed before headers'));
    frames.fail(new Error('Connection closed'));
  });
  t.after(() => { if (!socket.destroyed) socket.destroy(); });
  return {
    socket, headers: headers.promise,
    async handshake({ method = 'GET', version = '13', wsKey = key, protocols, origin, extra = Buffer.alloc(0) } = {}) {
      await once(socket, 'connect');
      const fields = [
        `${method} /ws HTTP/1.1`, `Host: ${new URL(url).host}`,
        'Upgrade: WebSocket', 'Connection: keep-alive, Upgrade',
        `Sec-WebSocket-Version: ${version}`, `Sec-WebSocket-Key: ${wsKey}`,
      ];
      if (protocols) fields.push(`Sec-WebSocket-Protocol: ${protocols}`);
      if (origin) fields.push(`Origin: ${origin}`);
      socket.write(Buffer.concat([Buffer.from(fields.join('\r\n') + '\r\n\r\n'), extra]));
      return headers.promise;
    },
    frame: (opcode, payload) => frames.next(frame => frame.opcode === opcode && (!payload || frame.payload.equals(Buffer.from(payload)))),
    async text(type) {
      const frame = await frames.next(frame => frame.opcode === 1 && JSON.parse(frame.payload).type === type);
      assert.equal(frame.fin, true);
      return JSON.parse(frame.payload);
    },
  };
}

test('dev WebSocket upgrades RFC 6455 and retains SSE and HTTP state', { timeout: 20_000 }, async t => {
  const dev = await makeProject(t, { 'main.ts': 'globalThis.value = 1;' }).startDev('main.ts');
  const plain = await dev.get('ws');
  assert.equal(plain.status, 426);
  assert.equal(plain.headers.get('upgrade'), 'websocket');
  assert.equal(plain.headers.get('sec-websocket-version'), '13');
  assert.equal((await fetch(dev.url + 'ws', { method: 'HEAD' })).status, 426);
  assert.equal((await fetch(dev.url + 'ws', { method: 'POST' })).status, 405);

  const raw = rawSocket(t, dev.url);
  const handshake = await raw.handshake({
    protocols: 'other, flow-hmr, vite-hmr', origin: 'http://localhost:3000',
    extra: clientFrame(9, 'early'),
  });
  assert.equal(handshake.status, 101);
  assert.equal(handshake.headers.upgrade, 'websocket');
  assert.equal(handshake.headers.connection, 'Upgrade');
  assert.equal(handshake.headers['sec-websocket-accept'], 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  assert.equal(handshake.headers['sec-websocket-protocol'], 'vite-hmr');
  assert.deepEqual(await raw.text('connected'), { type: 'connected' });
  const state = await dev.getState();
  assert.deepEqual(await raw.text('custom'), { type: 'custom', event: 'flow:state', data: state });
  assert.deepEqual(await raw.frame(10, 'early'), { opcode: 10, fin: true, payload: Buffer.from('early') });

  const sse = dev.events();
  assert.deepEqual(await sse.nextEvent(), state);
  const invalid = rawSocket(t, dev.url);
  assert.equal((await invalid.handshake({ wsKey: 'not-base64' })).status, 400);
  const old = rawSocket(t, dev.url);
  const oldReply = await old.handshake({ version: '12' });
  assert.equal(oldReply.status, 426);
  assert.equal(oldReply.headers['sec-websocket-version'], '13');
  const origin = rawSocket(t, dev.url);
  assert.equal((await origin.handshake({ origin: 'https://evil.example' })).status, 403);
});

test('named dev WebSocket identifies unique updates and reloads shared dependencies', { timeout: 20_000 }, async t => {
  const dev = await makeProject(t, {
    'main.ts': `import './part'; import './shared';`,
    'search.ts': `import './shared';`,
    'part.ts': `globalThis.value = 1; import.meta.hot.accept();`,
    'shared.ts': `globalThis.shared = 1; import.meta.hot.accept();`,
  }).startDev('--entry=main=main.ts', ['--entry', 'search=search.ts']);
  const ws = openWebSocket(t, dev.url, 'vite-hmr');
  await ws.opened;
  await ws.next('connected');
  const initial = await ws.next('custom', 'flow:state');
  assert.equal(initial.data.error, null);
  assert.equal((await dev.get('main.js')).status, 200);
  assert.equal((await dev.get('search.js')).status, 200);
  await dev.edit('part.ts', `globalThis.value = 2; import.meta.hot.accept();`);
  assert.equal((await ws.next('update')).updates[0].path, '/part.ts');
  const unique = await ws.next('custom', 'flow:state');
  assert.equal(unique.data.entryName, 'main');
  assert.notEqual(unique.data.hot, null);
  await dev.edit('shared.ts', `globalThis.shared = 2; import.meta.hot.accept();`);
  assert.deepEqual(await ws.next('full-reload'), { type: 'full-reload', path: '*' });
  const shared = await ws.next('custom', 'flow:state');
  assert.equal(shared.data.entryName, null);
  assert.equal(shared.data.hot, null);
});

test('dev WebSocket broadcasts Vite updates, errors and reloads alongside SSE and reconnect state', { timeout: 25_000 }, async t => {
  const part = n => `globalThis.value = ${n}; import.meta.hot.accept();`;
  const dev = await makeProject(t, {
    'main.ts': `import './part'; import './style.css';`,
    'part.ts': part(1),
    'style.css': 'body { color: red; }',
  }).startDev('main.ts');
  const ws = openWebSocket(t, dev.url, 'vite-hmr');
  await ws.opened;
  assert.deepEqual(await ws.next('connected'), { type: 'connected' });
  const first = await ws.next('custom', 'flow:state');
  const sse = dev.events();
  assert.deepEqual(await sse.nextEvent(), first.data);

  await dev.edit('part.ts', part(2));
  const js = await ws.next('update');
  const jsState = await ws.next('custom', 'flow:state');
  assert.equal(js.updates.length, 1);
  assert.equal(js.updates[0].type, 'js-update');
  assert.equal(js.updates[0].path, '/part.ts');
  assert.equal(js.updates[0].acceptedPath, '/part.ts');
  assert.ok(Number.isSafeInteger(js.updates[0].timestamp) && js.updates[0].timestamp > 0);
  assert.equal(jsState.data.hot, 1);
  assert.equal(jsState.data.previous, first.data.version);
  assert.deepEqual(await sse.nextEvent(), jsState.data);

  await dev.edit('style.css', 'body { color: blue; }');
  const css = await ws.next('update');
  assert.equal(css.updates[0].type, 'css-update');
  assert.equal(css.updates[0].path, '/style.css');
  const cssState = await ws.next('custom', 'flow:state');
  assert.equal(cssState.data.cssOnly, true);
  assert.deepEqual(await sse.nextEvent(), cssState.data);

  await dev.edit('part.ts', `import './missing.js';`);
  const error = await ws.next('error');
  assert.match(error.err.message, /missing\.js/);
  assert.equal(error.err.stack, '');
  const failed = await ws.next('custom', 'flow:state');
  assert.equal(failed.data.error, error.err.message);
  assert.deepEqual(await sse.nextEvent(), failed.data);

  await dev.edit('part.ts', part(3));
  assert.deepEqual(await ws.next('full-reload'), { type: 'full-reload', path: '*' });
  const recovered = await ws.next('custom', 'flow:state');
  assert.equal(recovered.data.error, null);
  assert.equal(recovered.data.hot, null);
  assert.deepEqual(await sse.nextEvent(), recovered.data);

  await ws.close();
  const reconnect = openWebSocket(t, dev.url, 'flow-hmr');
  await reconnect.opened;
  assert.equal(reconnect.socket.protocol, 'flow-hmr');
  assert.deepEqual(await reconnect.next('connected'), { type: 'connected' });
  assert.deepEqual(await reconnect.next('custom', 'flow:state'), recovered);
  assert.deepEqual(await dev.getState(), recovered.data);

  await dev.edit('main.ts', `globalThis.entry = 'changed';`);
  assert.deepEqual(await reconnect.next('full-reload'), { type: 'full-reload', path: '*' });
  const fallback = await reconnect.next('custom', 'flow:state');
  assert.equal(fallback.data.hot, null);
  assert.deepEqual(await sse.nextEvent(), fallback.data);
});

test('dev WebSocket handles masked ping, fragmented text, pong and close', { timeout: 20_000 }, async t => {
  const dev = await makeProject(t, { 'main.ts': 'globalThis.value = 1;' }).startDev('main.ts');
  const ws = rawSocket(t, dev.url);
  assert.equal((await ws.handshake()).status, 101);
  await ws.text('connected');
  await ws.text('custom');
  ws.socket.write(clientFrame(9, 'hello'));
  assert.deepEqual(await ws.frame(10, 'hello'), { opcode: 10, fin: true, payload: Buffer.from('hello') });
  const ping = Buffer.from('{"type": "ping"}');
  ws.socket.write(clientFrame(1, ping.subarray(0, 5), { fin: false }));
  ws.socket.write(clientFrame(9, 'between'));
  assert.deepEqual(await ws.frame(10, 'between'), { opcode: 10, fin: true, payload: Buffer.from('between') });
  ws.socket.write(clientFrame(0, ping.subarray(5)));
  assert.deepEqual(await ws.text('pong'), { type: 'pong' });
  ws.socket.write(clientFrame(10, 'ignored'));
  ws.socket.write(clientFrame(8, Buffer.from([3, 232])));
  assert.deepEqual(await ws.frame(8, Buffer.from([3, 232])), { opcode: 8, fin: true, payload: Buffer.from([3, 232]) });

  const invalid = rawSocket(t, dev.url);
  assert.equal((await invalid.handshake()).status, 101);
  await invalid.text('connected');
  await invalid.text('custom');
  invalid.socket.write(clientFrame(1, 'unmasked', { masked: false }));
  assert.deepEqual(await invalid.frame(8, Buffer.from([3, 234])), { opcode: 8, fin: true, payload: Buffer.from([3, 234]) });
});

test('dev WebSocket sends the initial build error and reloads after recovery', { timeout: 20_000 }, async t => {
  const dev = await makeProject(t, { 'main.ts': `import './missing.js';` }).startDev('main.ts');
  const ws = openWebSocket(t, dev.url);
  await ws.opened;
  assert.deepEqual(await ws.next('connected'), { type: 'connected' });
  const error = await ws.next('error');
  assert.match(error.err.message, /missing\.js/);
  const initial = await ws.next('custom', 'flow:state');
  assert.equal(initial.data.error, error.err.message);
  assert.deepEqual(initial.data, await dev.getState());
  await dev.edit('main.ts', 'globalThis.recovered = true;');
  assert.deepEqual(await ws.next('full-reload'), { type: 'full-reload', path: '*' });
  const recovered = await ws.next('custom', 'flow:state');
  assert.equal(recovered.data.error, null);
  assert.equal(recovered.data.previous, initial.data.version);
});

test('host WebSocket preserves browser state, reconnects and reloads unsupported edits', {
  skip: !process.env.FLOW_PLAYWRIGHT, timeout: 35_000,
}, async t => {
  const { chromium } = await import(process.env.FLOW_PLAYWRIGHT);
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.__flowDevTransport = 'websocket';
    const Native = window.WebSocket;
    window.flowSockets = [];
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args);
        window.flowSockets.push(this);
      }
    };
  });
  const part = n => `
    globalThis.value = ${n};
    const hot = import.meta.hot;
    globalThis.count = hot.data.count ?? 0;
    hot.dispose(data => { data.count = globalThis.count + 1; });
    hot.accept();`;
  const dev = await makeProject(t, {
    'main.ts': `import './part'; import './style.css';`,
    'part.ts': part(1),
    'style.css': 'body { color: red; }',
  }).startDev('main.ts');
  await page.goto(dev.url);
  await page.waitForFunction(() => window.value === 1 && window.flowSockets[0]?.readyState === 1);
  await page.evaluate(() => {
    window.marker = 'kept';
    window.count = 7;
    window.hostEvents = [];
    window.host = new WebSocket('ws://' + location.host + '/ws', 'vite-hmr');
    window.host.onmessage = event => window.hostEvents.push(JSON.parse(event.data));
  });
  await page.waitForFunction(() => window.hostEvents.some(event => event.type === 'connected'));
  await dev.edit('part.ts', part(2));
  await page.waitForFunction(() => window.value === 2 && window.count === 8);
  assert.equal(await page.evaluate(() => window.marker), 'kept');
  await page.waitForFunction(() => window.hostEvents.some(event => event.type === 'update' && event.updates[0].type === 'js-update'));
  await dev.edit('style.css', 'body { color: blue; }');
  await page.waitForFunction(() => getComputedStyle(document.body).color === 'rgb(0, 0, 255)');
  assert.equal(await page.evaluate(() => window.marker), 'kept');
  await page.waitForFunction(() => window.hostEvents.some(event => event.type === 'update' && event.updates[0].type === 'css-update'));

  await page.evaluate(() => window.flowSockets[0].close());
  await page.waitForFunction(() => window.flowSockets.length >= 3 && window.flowSockets[2].readyState === 1);
  assert.equal(await page.evaluate(() => window.marker), 'kept');
  await dev.edit('part.ts', `import './missing.js';`);
  await page.getByText(/Flow build failed/).waitFor();
  await page.waitForFunction(() => window.hostEvents.some(event => event.type === 'error'));
  await dev.edit('part.ts', part(3));
  await page.waitForFunction(() => window.value === 3 && !window.marker);
  assert.equal(await page.locator('pre').count(), 0);
  assert.deepEqual(errors, []);
});
