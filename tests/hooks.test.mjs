import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { cli, makeProject, runBuild, standaloneEnv } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();

const plugin = `#!${python}
import json, pathlib, sys
r = json.load(sys.stdin)
event = r['hook']
root = pathlib.Path(r['root'])
if event == 'resolve' and r['specifier'] == 'virtual:generated':
    out = {'id': 'virtual:generated', 'resolveDir': 'src', 'watchFiles': ['config.json']}
elif event == 'load' and r['id'] == 'virtual:generated':
    config = json.loads((root / 'config.json').read_text())
    out = {'code': 'import {host} from "virtual:host"; export const value = ' + json.dumps(config['value']) + ' + host;',
           'watchFiles': ['config.json']}
elif event == 'resolve' and r['specifier'] == 'virtual:host':
    out = {'id': 'virtual:host'}
elif event == 'load' and r['id'] == 'virtual:host':
    out = {'code': 'export const host = "H";'}
elif event == 'transform' and r['id'].endswith('/src/main.js'):
    out = {'code': 'import {value} from "virtual:generated"; globalThis.pluginValue = value;\\n' + r['code'],
           'metadata': {'package': 'host', 'version': 1}}
elif event == 'emit':
    config = json.loads((root / 'config.json').read_text())
    out = {'outputs': [
        {'path': 'generated/output.txt', 'content': config['value'] + ':' + r['command'] + ':' + r['mode']},
        {'path': 'static/copied.txt', 'file': 'static/source.txt'},
        {'path': 'generated/metadata.json', 'content': json.dumps(r['metadata'])},
        {'path': 'generated/outputs.json', 'content': json.dumps(r['outputs'])},
    ]}
else:
    out = None
print(json.dumps(out))
`;

function project(t, extra = {}) {
  const p = makeProject(t, {
    'src/main.js': 'globalThis.application = "original";\n',
    'config.json': '{"value":"first"}',
    'static/source.txt': 'copied first',
    'plugin.py': plugin,
    ...extra,
  }, 'flow-hooks-');
  chmodSync(join(p.dir, 'plugin.py'), 0o755);
  return p;
}

function output(dir, file) {
  return readFileSync(join(dir, file), 'utf8');
}

const identityPlugin = `#!${python}
import json, pathlib, sys
r = json.load(sys.stdin)
outdir = pathlib.Path(r['outdir'])
outdir.mkdir(parents=True, exist_ok=True)
with (outdir / 'requests.jsonl').open('a') as log:
    log.write(json.dumps(r) + '\\n')
event = r['hook']
out = None
if event == 'transform' and r['id'].endswith('/shared.js'):
    out = {'code': r['code'].replace('TOKEN', r.get('entryName', 'positional'))}
elif event == 'emit':
    name = r.get('entryName')
    path = 'generated/' + (name if name else 'positional' if r.get('entry') else 'all') + '.json'
    out = {'outputs': [{'path': path, 'content': json.dumps(r)}]}
print(json.dumps(out))
`;

function identityProject(t) {
  const p = project(t, {
    'src/main.js': `import { value } from './shared'; export const valueFromMain = value;`,
    'src/search.js': `import { value } from './shared'; export const valueFromSearch = value;`,
    'src/shared.js': `export const value = 'TOKEN';`,
    'identity.py': identityPlugin,
  });
  chmodSync(join(p.dir, 'identity.py'), 0o755);
  return p;
}

function requests(dir) {
  return output(dir, 'requests.jsonl').trim().split('\n').map(line => JSON.parse(line));
}

test('named build hooks expose entry context and identify per-entry and aggregate outputs', t => {
  const p = identityProject(t);
  const result = spawnSync(cli, ['build', '--entry', 'main=src/main.js', '--entry', 'search=src/search.js',
    '--library', 'cjs', '--sourcemap', '--hash', '--plugin', './identity.py'],
  { cwd: p.dir, env: standaloneEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const out = join(p.dir, 'dist');
  const manifest = JSON.parse(output(out, 'manifest.json'));
  for (const name of ['main', 'search']) {
    const context = { module: { exports: {} } };
    runInNewContext(output(out, manifest[`${name}.js`]), context);
    assert.equal(context.module.exports[name === 'main' ? 'valueFromMain' : 'valueFromSearch'], name);
    const emit = JSON.parse(output(out, `generated/${name}.json`));
    assert.equal(emit.entryName, name);
    assert.equal(emit.entryFile, realpathSync(join(p.dir, `src/${name}.js`)));
    assert.equal(emit.entry, `src/${name}.js`);
    assert.equal(emit.outputs[`${name}.js`], manifest[`${name}.js`]);
    assert.equal(emit.entryOutputs[`${name}.js.map`], manifest[`${name}.js.map`]);
  }
  const aggregate = JSON.parse(output(out, 'generated/all.json'));
  assert.equal(aggregate.entry, '');
  assert.equal(aggregate.entryName, undefined);
  assert.deepEqual(aggregate.entries.map(entry => [entry.name, entry.file, entry.outputs[`${entry.name}.js`]]),
    [['main', realpathSync(join(p.dir, 'src/main.js')), manifest['main.js']],
      ['search', realpathSync(join(p.dir, 'src/search.js')), manifest['search.js']]]);
  const logged = requests(out);
  const shared = logged.filter(r => r.hook === 'transform' && r.id.endsWith('/shared.js'));
  assert.deepEqual(shared.map(r => [r.entryName, r.entryFile]), [
    ['main', realpathSync(join(p.dir, 'src/main.js'))],
    ['search', realpathSync(join(p.dir, 'src/search.js'))],
  ]);
  assert.ok(logged.some(r => r.hook === 'resolve' && r.specifier === './shared' && r.entryName === 'search'));
});

test('positional build emit keeps its legacy entry while adding the canonical file', t => {
  const p = identityProject(t);
  runBuild(p.dir, 'src/main.js', ['--plugin', './identity.py', '--static', 'static/source.txt=data.[contenthash].txt']);
  const emit = JSON.parse(output(join(p.dir, 'dist'), 'generated/positional.json'));
  assert.equal(emit.entry, realpathSync(join(p.dir, 'src/main.js')));
  assert.equal(emit.entryFile, emit.entry);
  assert.equal(emit.entryName, undefined);
  const copy = emit.outputs['data.[contenthash].txt'];
  assert.match(copy, /^data\.[0-9a-f]{8}\.txt$/);
  assert.equal(output(join(p.dir, 'dist'), copy), 'copied first');
});

test('named dev hooks keep entry context across shared module transforms and emits', async t => {
  const p = identityProject(t);
  const dev = await p.startDev('--entry=main=src/main.js', ['--entry', 'search=src/search.js',
    '--plugin', './identity.py', '--sourcemap']);
  assert.equal((await dev.getState()).error, null);
  for (const name of ['main', 'search']) {
    const emit = await (await dev.get(`generated/${name}.json`)).json();
    assert.equal(emit.entryName, name);
    assert.equal(emit.entryFile, realpathSync(join(p.dir, `src/${name}.js`)));
    assert.equal(emit.entry, `src/${name}.js`);
    assert.equal(emit.outputs[`${name}.js`], `${name}.js`);
    assert.match(await (await dev.get(`${name}.js`)).text(), new RegExp(`value = ['"]${name}['"]`));
  }
  const aggregate = await (await dev.get('generated/all.json')).json();
  assert.deepEqual(aggregate.entries.map(entry => [entry.name, entry.outputs[`${entry.name}.js`]]),
    [['main', 'main.js'], ['search', 'search.js']]);
  const shared = requests(dev.out).filter(r => r.hook === 'transform' && r.id.endsWith('/shared.js'));
  assert.deepEqual(shared.map(r => r.entryName), ['main', 'search']);
  const initial = await dev.getState();
  await dev.edit('src/shared.js', `export const value = 'TOKEN2';`);
  const changed = await dev.waitForState(s => s.version !== initial.version && !s.error, 'shared plugin transform');
  assert.equal(changed.hot, null);
  for (const name of ['main', 'search']) {
    assert.match(await (await dev.get(`${name}.js`)).text(), new RegExp(`value = ['"]${name}2['"]`));
  }
});

test('native plugins resolve/load virtual modules, transform sources, and emit output in builds', t => {
  const p = project(t);
  const result = runBuild(p.dir, 'src/main.js', ['--plugin', './plugin.py', '--sourcemap', '--hash'], { env: standaloneEnv });
  assert.match(result.stdout, /Flow built/);
  const out = join(p.dir, 'dist');
  const manifest = JSON.parse(output(out, 'manifest.json'));
  assert.match(manifest['bundle.js'], /^bundle\.[0-9a-f]{8}\.js$/);
  const context = {};
  runInNewContext(output(out, manifest['bundle.js']), context);
  assert.equal(context.pluginValue, 'firstH');
  assert.equal(context.application, 'original');
  assert.equal(output(out, 'generated/output.txt'), 'first:build:development');
  assert.equal(output(out, 'static/copied.txt'), 'copied first');
  assert.deepEqual(JSON.parse(output(out, 'generated/metadata.json')), {
    [realpathSync(join(p.dir, 'src/main.js'))]: { package: 'host', version: 1 },
  });
  assert.equal(JSON.parse(output(out, 'generated/outputs.json'))['bundle.js'], manifest['bundle.js']);
  const map = JSON.parse(output(out, manifest['bundle.js.map']));
  const main = map.sources.indexOf(realpathSync(join(p.dir, 'src/main.js')));
  assert.notEqual(main, -1);
  assert.equal(map.sourcesContent[main], 'globalThis.application = "original";\n');
  const generated = output(out, manifest['bundle.js']).split('\n');
  const line = generated.findIndex(value => value.includes('globalThis.application'));
  const col = generated[line].indexOf('application');
  const mapping = decodeSourceMapV3(map).find(value => value.srcIdx === main && value.genLine === line && value.genCol === col);
  assert.deepEqual(mapping && [mapping.origLine, mapping.origCol], [0, 11]);
});

test('dev invalidates virtual modules and outputs when external plugin inputs change', async t => {
  const p = project(t);
  const dev = await p.startDev('src/main.js', ['--plugin', './plugin.py', '--sourcemap']);
  const initial = await dev.getState();
  assert.equal(initial.error, null);
  assert.equal(await (await dev.get('generated/output.txt')).text(), 'first:dev:development');
  assert.equal(await (await dev.get('static/copied.txt')).text(), 'copied first');
  const context = {};
  runInNewContext(await (await dev.get('bundle.js')).text(), context);
  assert.equal(context.pluginValue, 'firstH');
  const devMap = JSON.parse(await (await dev.get('bundle.js.map')).text());
  const source = devMap.sources.indexOf(realpathSync(join(p.dir, 'src/main.js')));
  assert.equal(devMap.sourcesContent[source], 'globalThis.application = "original";\n');
  const lines = (await (await dev.get('bundle.js')).text()).split('\n');
  const line = lines.findIndex(value => value.includes('globalThis.application'));
  const col = lines[line].indexOf('application');
  const mapping = decodeSourceMapV3(devMap).find(value => value.srcIdx === source && value.genLine === line && value.genCol === col);
  assert.deepEqual(mapping && [mapping.origLine, mapping.origCol], [0, 11]);
  await dev.edit('config.json', '{"value":"second"}');
  const next = await dev.waitForState(s => s.version !== initial.version && !s.error, 'plugin configuration edit');
  assert.equal(next.hot, null);
  const updated = {};
  runInNewContext(await (await dev.get('bundle.js')).text(), updated);
  assert.equal(updated.pluginValue, 'secondH');
  assert.equal(await (await dev.get('generated/output.txt')).text(), 'second:dev:development');
  await dev.edit('static/source.txt', 'copied second');
  await dev.waitForState(s => s.version !== next.version && !s.error, 'copied plugin input edit');
  assert.equal(await (await dev.get('static/copied.txt')).text(), 'copied second');
});

test('plugins chain transforms and explicit virtual files retain precedence', t => {
  const second = `#!${python}
import json, sys
r = json.load(sys.stdin)
out = None
if r['hook'] == 'resolve' and r['specifier'] == 'virtual:explicit':
    out = {'id':'virtual:wrong'}
elif r['hook'] == 'transform' and r['id'].endswith('/src/main.js'):
    out = {'code': r['code'] + '\\nglobalThis.chain = ' + json.dumps(r['metadata']['package']) + ' + "-second";',
           'metadata': {'second': True}}
print(json.dumps(out))
`;
  const p = project(t, {
    'src/main.js': 'import explicit from "virtual:explicit"; globalThis.explicit = explicit;\n',
    'src/explicit.js': 'export default "file";',
    'second.py': second,
  });
  chmodSync(join(p.dir, 'second.py'), 0o755);
  runBuild(p.dir, 'src/main.js', ['--plugin', './plugin.py', '--plugin=./second.py',
    '--virtual', 'virtual:explicit=src/explicit.js']);
  const context = {};
  runInNewContext(output(join(p.dir, 'dist'), 'bundle.js'), context);
  assert.equal(context.explicit, 'file');
  assert.equal(context.chain, 'host-second');
  assert.deepEqual(JSON.parse(output(join(p.dir, 'dist'), 'generated/metadata.json')), {
    [realpathSync(join(p.dir, 'src/main.js'))]: { package: 'host', version: 1, second: true },
  });
});

test('explicit plugin source maps compose with Flow mappings', t => {
  const explicit = `#!${python}
import json, sys
r = json.load(sys.stdin)
out = None
if r['hook'] == 'transform' and r['id'].endswith('/src/main.js'):
    out = {'code': r['code'].replace('OLD', 'NEW'),
           'map': {'version': 3, 'sources': [r['id']], 'names': [], 'mappings': 'AAAA,mBAAmB'}}
print(json.dumps(out))
`;
  const p = project(t, { 'src/main.js': 'globalThis.value = "OLD";\n', 'explicit.py': explicit });
  chmodSync(join(p.dir, 'explicit.py'), 0o755);
  runBuild(p.dir, 'src/main.js', ['--plugin', './explicit.py', '--sourcemap']);
  const out = join(p.dir, 'dist');
  const script = output(out, 'bundle.js');
  const context = {};
  runInNewContext(script, context);
  assert.equal(context.value, 'NEW');
  const map = JSON.parse(output(out, 'bundle.js.map'));
  const source = map.sources.indexOf(realpathSync(join(p.dir, 'src/main.js')));
  assert.equal(map.sourcesContent[source], 'globalThis.value = "OLD";\n');
  const lines = script.split('\n');
  const line = lines.findIndex(value => value.includes('globalThis.value'));
  const col = lines[line].indexOf('"NEW"');
  const mapping = decodeSourceMapV3(map).find(value => value.srcIdx === source && value.genLine === line && value.genCol === col);
  assert.deepEqual(mapping && [mapping.origLine, mapping.origCol], [0, 19]);
});

test('minified source maps preserve transformed original columns', t => {
  const explicit = `#!${python}
import json, sys
r = json.load(sys.stdin)
out = None
if r['hook'] == 'transform' and r['id'].endswith('/src/main.js'):
    out = {'code': r['code'].replace('OLD', 'NEW'),
           'map': {'version': 3, 'sources': [r['id']], 'names': [], 'mappings': 'AAAA,mBAAmB'}}
print(json.dumps(out))
`;
  const p = project(t, { 'src/main.js': 'globalThis.value = "OLD";\n', 'explicit.py': explicit });
  chmodSync(join(p.dir, 'explicit.py'), 0o755);
  runBuild(p.dir, 'src/main.js', ['--plugin', './explicit.py', '--minify', '--sourcemap']);
  const out = join(p.dir, 'dist');
  const script = output(out, 'bundle.js');
  const map = JSON.parse(output(out, 'bundle.js.map'));
  const source = map.sources.indexOf(realpathSync(join(p.dir, 'src/main.js')));
  assert.equal(map.sourcesContent[source], 'globalThis.value = "OLD";\n');
  const lines = script.split('\n');
  const line = lines.findIndex(value => value.includes('globalThis.value'));
  const col = lines[line].indexOf('"NEW"');
  const mapping = decodeSourceMapV3(map).find(value => value.srcIdx === source && value.genLine === line && value.genCol === col);
  assert.deepEqual(mapping && [mapping.origLine, mapping.origCol], [0, 19]);
});

test('named library builds and workers share the hook contract', t => {
  const worker = `#!${python}
import json, sys
r = json.load(sys.stdin)
out = None
if r['hook'] == 'transform' and r['id'].endswith('/job.js'):
    out = {'code': 'globalThis.workerHook = "yes";\\n' + r['code']}
print(json.dumps(out))
`;
  const p = project(t, {
    'job.js': 'self.postMessage("job");',
    'worker.py': worker,
  });
  chmodSync(join(p.dir, 'worker.py'), 0o755);
  runBuild(p.dir, 'src/main.js', ['--plugin', './plugin.py', '--plugin', './worker.py',
    '--worker', 'job.js=job.js', '--library', '--global-name', 'Host.App']);
  const out = join(p.dir, 'dist');
  const context = {};
  runInNewContext(output(out, 'main.js'), context);
  assert.equal(context.pluginValue, 'firstH');
  assert.equal(context.application, 'original');
  const messages = [];
  const workerContext = { self: { postMessage: value => messages.push(value) } };
  runInNewContext(output(out, 'job.js'), workerContext);
  assert.equal(workerContext.workerHook, 'yes');
  assert.deepEqual(messages, ['job']);
  assert.equal(existsSync(join(out, 'index.html')), false);
});

test('lazy virtual modules use the same resolver and emit mapped chunks', async t => {
  const lazy = `#!${python}
import json, sys
r = json.load(sys.stdin)
out = None
if r['hook'] == 'resolve' and r['specifier'] == 'virtual:lazy':
    out = {'id':'virtual:lazy'}
elif r['hook'] == 'load' and r['id'] == 'virtual:lazy':
    out = {'code':'export const value = "lazy";'}
print(json.dumps(out))
`;
  const p = project(t, { 'src/main.js': 'globalThis.load = () => import("virtual:lazy");', 'lazy.py': lazy });
  chmodSync(join(p.dir, 'lazy.py'), 0o755);
  runBuild(p.dir, 'src/main.js', ['--plugin', './lazy.py', '--hash', '--sourcemap']);
  const out = join(p.dir, 'dist');
  const manifest = JSON.parse(output(out, 'manifest.json'));
  const context = {
    document: { currentScript: { src: 'https://example.org/' + manifest['bundle.js'] } },
    __veinLoadChunk: file => runInNewContext(output(out, file), context),
  };
  runInNewContext(output(out, manifest['bundle.js']), context);
  const module = await context.load();
  assert.equal(module.value, 'lazy');
  const chunk = Object.values(manifest).find(name => name.startsWith('chunk-') && name.endsWith('.js'));
  const map = JSON.parse(output(out, chunk + '.map'));
  const source = map.sources.indexOf('virtual:lazy');
  assert.notEqual(source, -1);
  assert.equal(map.sourcesContent[source], 'export const value = "lazy";');
});

test('plugin failures and unsafe output paths are explicit', t => {
  const p = project(t, {
    'plugin.py': `#!${python}
import json, sys
r = json.load(sys.stdin)
if r['hook'] == 'emit':
    print(json.dumps({'outputs':[{'path':'../escape','content':'bad'}]}))
else:
    print('null')
`,
  });
  chmodSync(join(p.dir, 'plugin.py'), 0o755);
  const result = runBuild(p.dir, 'src/main.js', ['--plugin', './plugin.py'], { expectSuccess: false });
  assert.match(result.stderr, /Plugin .*emit.*invalid output path/);
});
