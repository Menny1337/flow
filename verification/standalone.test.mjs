import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

test('build/vein resolves paths and packages from another project', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'vein external app-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../build/vein', import.meta.url));
  const pkg = join(cwd, 'node_modules', '@fixture', 'text');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    exports: { './label': { browser: './browser.mjs', default: './default.mjs' } },
  }));
  writeFileSync(join(pkg, 'browser.mjs'), 'export default "browser"');
  writeFileSync(join(cwd, 'input file.ts'), `
    import label from '@fixture/text/label';
    const answer: string = label + '-' + process.env.NODE_ENV;
    globalThis.result = answer;
  `);
  // Standalone `vein dev` with PATH="" is verified in tests/dev.test.mjs.
  for (const [dir, mode, flags] of [
    ['dist', 'development', []],
    ['my output', 'production', ['--minify', '--outdir', 'my output']],
  ]) {
    execFileSync(cli, ['build', 'input file.ts', ...flags], { cwd, timeout: 15000, env: { PATH: '', HOME: cwd } });
    const context = {};
    runInNewContext(readFileSync(join(cwd, dir, 'bundle.js'), 'utf8'), context);
    assert.equal(context.result, 'browser-' + mode);
  }
});
