import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';

// Ask the project's pinned plugin for its own client, not a substitute registerSW.
export async function pwaArgs(root, registerType) {
  const require = createRequire(join(root, 'package.json'));
  const { VitePWA } = require('vite-plugin-pwa');
  const plugin = VitePWA({ registerType }).find(p => p.name === 'vite-plugin-pwa');
  await plugin.configResolved({
    root, base: '/', command: 'build', mode: 'production',
    build: { outDir: 'dist' }, publicDir: join(root, 'public'),
  });
  const id = 'virtual:pwa-register';
  const resolve = plugin.resolveId.handler ?? plugin.resolveId;
  const load = plugin.load.handler ?? plugin.load;
  const source = await load(await resolve(id));
  assert.match(source, /new Workbox\(["']\/sw\.js["']/);
  const file = '.realbench-pwa/register.js';
  const modules = join(root, dirname(file), 'node_modules');
  mkdirSync(modules, { recursive: true });
  // pnpm exposes Workbox to the plugin, not necessarily to the application.
  const fromPlugin = createRequire(require.resolve('vite-plugin-pwa'));
  const workbox = dirname(fromPlugin.resolve('workbox-window/package.json'));
  const link = join(modules, 'workbox-window');
  if (!existsSync(link)) symlinkSync(relative(modules, workbox), link, 'dir');
  assert.equal(realpathSync(link), workbox);
  writeFileSync(join(root, file), source);
  return ['--virtual', `${id}=${file}`];
}
