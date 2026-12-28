import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export async function startDevProcess(binary, args, { cwd, env, timeout = 10_000 }) {
  const child = spawn(binary, ['dev', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  let stdout = '';
  let stderr = '';
  const logs = () => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdout = (stdout + chunk).slice(-4000);
    const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    if (match && Number(match[1]) > 0) ready.resolve(match[0]);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exited = once(child, 'exit');
  exited.then(([code, signal]) => {
    ready.reject(new Error(`Flow dev exited early (${code}/${signal})\n${logs()}`));
  }, ready.reject);

  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      const [code, signal] = await exited;
      assert.ok((code === 0 && signal === null) || signal === 'SIGTERM',
        `Unexpected exit code=${code} signal=${signal}\n${logs()}`);
    } finally {
      clearTimeout(force);
    }
  }

  const timer = setTimeout(() => ready.reject(new Error(`Flow dev startup timeout\n${logs()}`)), timeout);
  try {
    const url = await ready.promise;
    return { url, logs, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function openSse(url, defaultTimeout = 12_000) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];
  let closed;

  const pump = fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal: controller.signal,
  }).then(async response => {
    assert.equal(response.status, 200, `SSE status ${response.status}`);
    assert.match(response.headers.get('content-type') || '', /text\/event-stream/i);
    let buffer = '';
    for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
      buffer = (buffer + text).replace(/\r\n/g, '\n');
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const lines = buffer.slice(0, sep).split('\n').filter(line => line.startsWith('data:'));
        buffer = buffer.slice(sep + 2);
        if (!lines.length) continue;
        const event = JSON.parse(lines.map(line => line.slice(5).trimStart()).join('\n'));
        if (waiters.length) waiters.shift().resolve(event);
        else events.push(event);
      }
    }
  }).catch(error => {
    closed = error;
  }).finally(() => {
    closed ??= new Error('SSE stream ended');
    for (const waiter of waiters.splice(0)) waiter.reject(closed);
  });

  async function nextEvent(timeoutMs = defaultTimeout) {
    if (events.length) return events.shift();
    if (closed) throw closed;
    const waiter = Promise.withResolvers();
    waiters.push(waiter);
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      waiter.reject(new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`));
    }, timeoutMs);
    try {
      return await waiter.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    nextEvent,
    async [Symbol.asyncDispose]() {
      controller.abort();
      await pump;
    },
  };
}
