import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { cli, makeProject } from './project.mjs';

const env = { PATH: '', VITE_PRIVATE: 'host-only-sentinel' };
const flags = [
  '--define', 'import.meta.env.VITE_APP_DISABLE_SENTRY="true"',
  '--define', 'import.meta.env.MODE="first"',
  '--define', 'import.meta.env.MODE="preview"',
  '--define', 'LABEL="public"',
];

function project(t, source) {
  return makeProject(t, { 'main.ts': source, '.env': 'VITE_FILE=file-only-sentinel\n' }, 'flow-env-');
}

function evaluate(script) {
  assert.doesNotMatch(script, /host-only-sentinel|file-only-sentinel/);
  const context = {};
  runInNewContext(script, context, { timeout: 3000 });
  return Array.from(context.result);
}

test('import.meta.env follows build mode without any flags and folds dead imports', t => {
  const { dir: cwd } = project(t, `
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
  const { dir: cwd, startDev } = project(t, source);
  const expected = ['preview', 'preview', true, 'true', 'import.meta.env.MODE /public',
    'member', 'import.meta.env.DEV', undefined, undefined];
  const built = spawnSync(cli, ['build', 'main.ts', '--minify', ...flags], { cwd, env, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual(evaluate(readFileSync(join(cwd, 'dist/bundle.js'), 'utf8')), [...expected, false]);

  const dev = await startDev('main.ts', flags, env);
  const response = await dev.get('bundle.js');
  assert.equal(response.status, 200);
  assert.deepEqual(evaluate(await response.text()), [...expected, true]);
});
