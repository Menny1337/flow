import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { command } from './index.mjs';

test('current Vein receives explicit aliases without changing historical commands', async () => {
  const root = import.meta.dirname;
  const options = { root, entry: join(root, 'main.js'), mode: 'production', outdir: join(root, 'dist'),
    aliases: { '@': 'web/src', path: 'node_modules/path-browserify' }, veinArgs: ['--condition', 'source'] };
  const spec = await command({ ...options, current: true, tool: 'vein', vein: '/vein' });
  assert.deepEqual(spec.args.slice(-6), ['--alias', `@=${root}/web/src`,
    '--alias', `path=${root}/node_modules/path-browserify`, ...options.veinArgs]);
  assert.equal(spec.execution, 'native');
  assert.equal(spec.comparable, true);
  const historical = await command({ ...options, tool: 'vein06', vein06: '/vein06' });
  assert.ok(!historical.args.includes('--alias') && !historical.args.includes('--condition'));
});
