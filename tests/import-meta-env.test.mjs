import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));
const env = { PATH: '', VITE_PRIVATE: 'host-only-sentinel' };
const flags = [
  '--define', 'import.meta.env.VITE_APP_DISABLE_SENTRY="true"',
  '--define', 'import.meta.env.MODE="first"',
  '--define', 'import.meta.env.MODE="preview"',
  '--define', 'LABEL="public"',
];

function project(t, source) {
  const cwd = mkdtempSync(join(tmpdir(), 'flow-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'main.ts'), source);
  writeFileSync(join(cwd, '.env'), 'VITE_FILE=file-only-sentinel\n');
  return cwd;
}

function evaluate(script) {
  assert.doesNotMatch(script, /host-only-sentinel|file-only-sentinel/);
  const context = {};
  runInNewContext(script, context, { timeout: 3000 });
  return Array.from(context.result);
}

test('import.meta.env follows build mode without any flags and folds dead imports', t => {
  const cwd = project(t, `
    if (import.meta.env.SSR) require('./not-in-browser.js');
    globalThis.result = [import.meta.env.DEV, import.meta.env.PROD,
      import.meta.env.MODE, import.meta.env.BASE_URL, import.meta.env.VITE_PRIVATE];
  `);
  for (const production of [false, true]) {
    const args = ['build', 'main.ts', ...(production ? ['--minify'] : [])];
    const built = spawnSync(cli, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(built.status, 0, built.stderr);
    assert.deepEqual(evaluate(readFileSync(join(cwd, 'dist/bundle.js'), 'utf8')),
      [!production, production, production ? 'production' : 'development', '/', undefined]);
  }
});

const source = `
  const other = { import: { meta: { env: { DEV: 'member' } } } };
  const key: string = 'MODE';
  const { VITE_APP_DISABLE_SENTRY } = import.meta.env;
  globalThis.result = [
    import /* gap */ .meta.env.MODE, import.meta.env[key],
    import.meta.env.VITE_APP_DISABLE_SENTRY === 'true', VITE_APP_DISABLE_SENTRY,
    \`import.meta.env.MODE \${\`\${import.meta.env.BASE_URL}\${LABEL}\`}\`,
    other.import.meta.env.DEV, /import.meta.env.DEV/.source,
    import.meta.env.VITE_PRIVATE, import.meta.env.VITE_FILE,
    import.meta.env.DEV,
  ];
`;

test('build and dev expose only explicit public settings and preserve template text', { timeout: 30_000 }, async t => {
  const cwd = project(t, source);
  const expected = ['preview', 'preview', true, 'true', 'import.meta.env.MODE /public',
    'member', 'import.meta.env.DEV', undefined, undefined];
  const built = spawnSync(cli, ['build', 'main.ts', '--minify', ...flags], { cwd, env, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(evaluate(readFileSync(join(cwd, 'dist/bundle.js'), 'utf8')), [...expected, false]);

  const server = spawn(cli, ['dev', 'main.ts', '--port', '0', ...flags], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(server, 'exit');
  try {
    const lines = createInterface({ input: server.stdout });
    for await (const line of lines) {
      const [url] = line.match(/http:\/\/127\.0\.0\.1:\d+\//) ?? [];
      if (!url) continue;
      const response = await fetch(url + 'bundle.js');
      assert.equal(response.status, 200);
      assert.deepEqual(evaluate(await response.text()), [...expected, true]);
      return;
    }
    assert.fail('Dev server exited before startup');
  } finally {
    server.kill();
    await exited;
  }
});
