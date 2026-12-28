import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('the demo resolves its JSX runtime from the app and emits its stylesheet and logo', t => {
  const app = resolve(import.meta.dirname, '../examples/demo');
  const out = mkdtempSync(join(tmpdir(), 'flow-demo-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  execFileSync(resolve(import.meta.dirname, '../build/flow'), [
    'build', 'main.tsx', '--outdir', out, '--sourcemap',
  ], { cwd: app, env: { PATH: '' }, timeout: 30_000 });

  const map = JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
  const runtime = createRequire(join(app, 'main.tsx')).resolve('react/jsx-runtime');
  assert.ok(map.sources.includes(runtime), `Expected the demo's JSX runtime: ${runtime}`);
  assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /href="(?:\.\/)?bundle\.css"/);
  const logo = readFileSync(join(app, 'mark.svg'));
  const assets = join(out, 'assets');
  assert.ok(readdirSync(assets).some(name => readFileSync(join(assets, name)).equals(logo)));
});
