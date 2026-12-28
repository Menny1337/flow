import assert from 'node:assert/strict';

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
    async close() {
      controller.abort();
      await pump;
    },
  };
}
