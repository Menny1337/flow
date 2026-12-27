import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

function project(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'vein-alias-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return { cwd: join(root, 'app'), env: { PATH: '' }, encoding: 'utf8', timeout: 10000 };
}

function execute(source) {
  const context = { URL, location: { href: 'http://localhost/bundle.js' } };
  runInNewContext(source, context);
  return context;
}

test('build and dev resolve cwd aliases inside dependencies and explicit and imported workers', async t => {
  const options = project(t, {
    'app/src/nested/main.js': `import worker from 'job?worker&url';
      globalThis.worker = worker;
      globalThis.value = require('nested') + require('@/label');`,
    'app/node_modules/nested/index.js': "module.exports = require('stream') + require('path');",
    'app/shims/stream.ts': "module.exports = 'S';",
    'shared/path.js': "module.exports = 'P';",
    'app/lib/label.js': "module.exports = 'L';",
    'app/src/jobs/job.ts': "globalThis.value = require('nested') + require('@/label');",
    'app/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['wrong/*'] } } }),
    'app/wrong/label.js': "module.exports = 'wrong';",
  });
  const args = ['src/nested/main.js', '--alias', 'stream=./shims/stream', '--alias=path=../shared/path.js',
    '--alias', '@=' + join(options.cwd, 'lib'), '--alias=job=./src/jobs/job.ts', '--worker', 'explicit.js=src/jobs/job.ts'];
  const check = async read => {
    const main = execute(await read('bundle.js'));
    assert.equal(main.value, 'SPL');
    assert.match(main.worker, /\/worker-[a-f0-9]+\.js$/);
    for (const file of [basename(main.worker), 'explicit.js']) {
      assert.equal(execute(await read(file)).value, 'SPL');
    }
  };
  const build = spawnSync(cli, ['build', ...args], options);
  assert.equal(build.status, 0, build.stderr);
  await check(file => readFileSync(join(options.cwd, 'dist', file), 'utf8'));

  const child = spawn(cli, ['dev', ...args, '--port', '0', '--outdir', 'dev'], options);
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, 'line'), exit.then(() => [stderr])]);
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    assert.ok(url, line);
    await check(async file => {
      const response = await fetch(url + file);
      assert.equal(response.status, 200, file);
      return response.text();
    });
  } finally {
    child.kill();
    await exit;
  }
});

test('scoped aliases prefer the longest slash boundary and preserve package exports', t => {
  const options = project(t, {
    'app/main.js': `globalThis.value = [require('@org/ui'), require('@org/ui/button'),
      require('@org/ui/button/icon'), require('@org/ui/buttons'), require('@org/ui-kit'),
      require('lib'), require('library')].join(',');`,
    'app/node_modules/@org/ui-kit/index.js': "module.exports = 'kit';",
    'app/node_modules/@org/replacement/package.json': JSON.stringify({
      exports: { '.': './main.js', './buttons': { custom: './plural.js' } },
    }),
    'app/node_modules/@org/replacement/main.js': "module.exports = 'root';",
    'app/node_modules/@org/replacement/plural.js': "module.exports = 'plural';",
    'app/button/index.js': "module.exports = 'specific';",
    'app/button/icon.ts': "module.exports = 'icon';",
    'app/node_modules/library/index.js': "module.exports = 'library';",
    'app/lib.js': "module.exports = 'lib';",
  });
  const flags = ['--alias=@org/ui=@org/replacement', '--alias=@org/ui/button=./button', '--alias=lib=./lib.js'];
  for (const order of [flags, flags.toReversed()]) {
    const result = spawnSync(cli, ['build', 'main.js', '--condition=custom', ...order], options);
    assert.equal(result.status, 0, result.stderr);
    const bundle = readFileSync(join(options.cwd, 'dist/bundle.js'), 'utf8');
    assert.equal(execute(bundle).value, 'root,specific,icon,plural,kit,lib,library');
  }
});

test('invalid aliases fail early and missing targets identify the import and importer', t => {
  const options = project(t, { 'app/main.js': "import 'ui/button';" });
  for (const args of [['--alias'], ['--alias', '--define=x=y'], ['--alias=ui'], ['--alias==pkg'],
    ['--alias=ui='], ['--alias=ui= '], ['--alias=./ui=pkg'], ['--alias=@org//ui=pkg'],
    ['--alias=ui/=pkg'], ['--alias=ui=one', '--alias', 'ui=two']]) {
    const result = spawnSync(cli, ['dev', 'main.js', ...args], options);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /--alias/);
  }
  const result = spawnSync(cli, ['build', 'main.js', '--alias=ui=./absent'], options);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--alias.*ui\/button.*absent\/button.*main\.js/);
});
