import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

function wideGraph(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vein-build-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, contents) => writeFileSync(join(dir, file), contents);
  const modules = Array.from({ length: 32 }, (_, i) => `m${i}.ts`);
  write('main.js', modules.map(file => `import './${file}';`).join('\n'));
  write('shared.ts', 'globalThis.order = []; export const offset: number = OFFSET;');
  for (const [i, file] of modules.entries()) {
    write(file, `import { offset } from './shared.ts'; globalThis.order.push(offset + ${i});`);
  }
  const build = (...args) => spawnSync(cli, ['build', './main.js', '--define', 'OFFSET=10', ...args], {
    cwd: dir, env: { PATH: '' }, encoding: 'utf8', timeout: 30_000,
  });
  const read = file => readFileSync(join(dir, 'dist', file), 'utf8');
  return { modules, write, build, read };
}

test('parallel reads and scope analysis preserve evaluation order and source IDs', t => {
  const { modules, build, read } = wideGraph(t);
  let previous;
  for (let run = 0; run < 3; run++) {
    const result = build('--sourcemap');
    assert.equal(result.status, 0, result.stderr);
    const script = read('bundle.js');
    const map = read('bundle.js.map');
    const context = {};
    runInNewContext(script, context, { timeout: 3000 });
    assert.deepEqual(Array.from(context.order), modules.map((_, i) => i + 10));
    const { sources, sourcesContent } = JSON.parse(map);
    assert.deepEqual(sources.map(s => basename(s)), ['main.js', ...modules, 'shared.ts']);
    assert.match(sourcesContent.at(-1), /offset: number = OFFSET/);
    if (previous) assert.deepEqual([script, map], previous);
    previous = [script, map];
  }
});

test('a nested resolution error precedes an invalid sibling found by a worker', t => {
  const { write, build } = wideGraph(t);
  write('shared.ts', `import './first-missing.js';`);
  write('m1.ts', Buffer.from([255]));
  const result = build();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cannot resolve '\.\/first-missing\.js' from '.*shared\.ts'/);
  write('shared.ts', 'export const offset = 1;');
  const invalid = build();
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid UTF-8 in .*m1\.ts/);
});

test('prefetched modules can switch to wrappers and split imports after comments or Unicode space', t => {
  const { write, build, read } = wideGraph(t);
  write('m1.ts', `globalThis.load = () => import /* split */ ('./lazy.js');`);
  write('m2.ts', 'globalThis.other = () => `${import\u00a0("./other.js")}`;');
  write('lazy.js', 'export const value = "lazy sentinel";');
  write('other.js', 'export const value = "other sentinel";');
  const result = build('--sourcemap');
  assert.equal(result.status, 0, result.stderr);
  assert.match(read('chunk-lazy.js'), /lazy sentinel/);
  assert.match(read('chunk-other.js'), /other sentinel/);
  assert.doesNotMatch(read('bundle.js'), /lazy sentinel|other sentinel/);
});
