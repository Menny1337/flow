import assert from 'node:assert/strict';
import { preparePnpm } from '../excalidraw/pnpm.mjs';
import { prepareMemosCss } from './tailwind.mjs';

export const project = {
  id: 'memos',
  repo: 'usememos/memos',
  ref: 'd45e355dfd0b7c292b8e25dfdbf005816b562613',
  entry: 'web/src/main.tsx',
  notes: 'MIT (LICENSE). Full web client, web/pnpm-lock.yaml, pnpm 11.0.1. The guest calendar probe uses local Connect responses, not the Go server. No standalone initial-page edit probe without that API.',
};

export async function prepare({ root, current }) {
  const html = preparePnpm(root, project, {
    archiveHash: '3399adb6f53a91a5ee2955f23837d28135562a3fe64ada05ded20326daa7a860',
    lockHash: '4527a093231ff5d717693d2eb3d1215b0d40f789ad8ac43262d7ca10166d740b',
    installDir: 'web', appDir: 'web', script: '/src/main.tsx',
  });
  return {
    entry: project.entry, html, defines: {}, aliases: { '@': 'web/src' },
    publicDir: current ? 'web/public' : undefined,
    adaptations: [
      'Frozen web install without lifecycle scripts. The benchmark HTML omits only the entry script; @ mirrors the Vite source alias.',
      current ? `${await prepareMemosCss(root)} Serve web/public at the site root.`
        : 'React Compiler, Tailwind, public assets and service worker generation belong to the upstream Vite pipeline.',
      'Browser verification supplies local Connect fixtures with an empty public feed and a guest 401 for RefreshToken.',
    ],
    original: { cmd: 'npm', args: ['run', 'build'], cwd: 'web', outdir: 'dist' },
  };
}

export async function verify({ page, url }) {
  const { origin } = new URL(url);
  await page.route(request => request.origin !== origin, route => route.abort('blockedbyclient'));
  const api = `${origin}/memos.api.`;
  await page.route(`${api}AuthService/RefreshToken`, route =>
    route.fulfill({ status: 401, json: { code: 'unauthenticated', message: 'Guest' } }));
  // InstanceProfile.access_mode (field 5, varint) = INSTANCE_ACCESS_MODE_PUBLIC (2).
  await page.route(`${api}InstanceService/GetInstanceProfile`, route =>
    route.fulfill({ contentType: 'application/proto', body: Buffer.from([0x28, 2]) }));
  for (const method of ['InstanceService/GetInstanceSetting', 'InstanceService/BatchGetInstanceSettings',
    'MemoService/ListMemos', 'UserService/ListUserStats']) {
    // An empty protobuf message is the default setting or an empty list.
    await page.route(api + method, route => route.fulfill({ contentType: 'application/proto', body: Buffer.alloc(0) }));
  }
  await page.goto(url);
  await page.getByRole('link', { name: 'Calendar', exact: true }).click();
  await page.waitForURL(/\/calendar\/\d{4}\/\d\d/);
  const month = new URL(page.url()).pathname;
  const next = page.getByRole('link', { name: 'Next month' });
  const target = new URL(await next.getAttribute('href'), url).pathname;
  assert.match(target, /^\/calendar\/\d{4}\/\d{2}$/);
  assert.notEqual(target, month);
  await next.click();
  await page.waitForURL(location => location.pathname === target);
  const [, , year, number] = target.split('/');
  await page.locator(`[data-calendar-date="${year}-${number}-01"]`).waitFor();
  await page.getByRole('link', { name: 'Previous month' }).click();
  await page.waitForURL(location => location.pathname === month);
}
