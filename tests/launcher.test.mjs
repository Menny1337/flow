import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

test('bin/flow resolves paths and packages from another project', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'flow external app-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../bin/flow', import.meta.url));
  const pkg = join(cwd, 'node_modules', '@fixture', 'text');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    exports: { './label': { browser: './browser.mjs', default: './default.mjs' } },
  }));
  writeFileSync(join(pkg, 'browser.mjs'), 'export default "browser"');
  writeFileSync(join(cwd, 'input file.ts'), `
    import label from 'virtual:label';
    const answer: string = label + '-' + process.env.NODE_ENV;
    globalThis.result = answer;
  `);
  writeFileSync(join(cwd, 'label provider.ts'), `export { default } from '@fixture/text/label';`);
  const mapping = ['--virtual', 'virtual:label=label provider.ts'];
  // Keep POSIX utilities for bin/flow's shell wrapper while omitting Node.
  for (const [dir, mode, flags] of [
    ['dist', 'development', []],
    ['my output', 'production', ['--minify', '--outdir', 'my output']],
  ]) {
    execFileSync(cli, ['build', 'input file.ts', ...mapping, ...flags], {
      cwd, timeout: 15000, env: { PATH: '/bin:/usr/bin', HOME: cwd },
    });
    const context = {};
    runInNewContext(readFileSync(join(cwd, dir, 'bundle.js'), 'utf8'), context);
    assert.equal(context.result, 'browser-' + mode);
  }
  const child = spawn(cli, ['dev', 'input file.ts', ...mapping, '--outdir', 'dev out', '--port', '0'], {
    cwd, env: { PATH: '/bin:/usr/bin', HOME: cwd }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dev startup timeout: ' + out)), 10000);
    child.stdout.on('data', chunk => {
      out += chunk;
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
    child.stderr.on('data', chunk => { out += chunk; });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`dev exited ${code}: ${out}`)); });
  });
  try {
    const res = await fetch(new URL('/__flow', url));
    assert.equal(res.status, 200);
    const state = await res.json();
    assert.equal(state.error, null);
    assert.ok(state.version);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
  }
});
