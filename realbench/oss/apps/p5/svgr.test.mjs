import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { prepareP5Icons } from './svgr.mjs';

const source = process.env.P5_ROOT;
test('p5 toolbar imports a real React SVG and explicit asset requests stay intact', {
  skip: !source && 'Set P5_ROOT to the prepared p5 app',
}, async t => {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'realbench-p5-icons-'));
  t.after(() => rmSync(isolatedRoot, { recursive: true, force: true }));
  for (const name of ['client', 'webpack', 'loadEnv.js', 'package.json']) {
    cpSync(join(source, name), join(isolatedRoot, name), { recursive: true });
  }
  symlinkSync(resolve(source, 'node_modules'), join(isolatedRoot, 'node_modules'), 'dir');
  const toolbar = join(isolatedRoot, 'client/modules/IDE/components/Header/Toolbar.jsx');
  const queries = "import url from './images/play.svg?byUrl';\nimport text from './images/play.svg?byContent';\n";
  const queryFile = join(isolatedRoot, 'client/queries.js');
  writeFileSync(queryFile, queries);

  const label = await prepareP5Icons({ isolatedRoot });
  const adapted = readFileSync(toolbar, 'utf8');
  assert.equal(await prepareP5Icons({ isolatedRoot }), label);
  assert.equal(readFileSync(toolbar, 'utf8'), adapted);
  assert.equal(readFileSync(queryFile, 'utf8'), queries);
  const [, specifier] = adapted.match(/import PlayIcon from '([^']+)'/);
  const { default: PlayIcon } = await import(pathToFileURL(resolve(dirname(toolbar), specifier)));
  const require = createRequire(toolbar);
  const element = require('react').createElement(PlayIcon, { focusable: 'false', 'aria-hidden': 'true' });
  const markup = require('react-dom/server').renderToStaticMarkup(element);
  assert.match(markup, /^<svg .*viewBox="0 0 16 16"/);
  assert.match(markup, /aria-hidden="true"/);
  assert.match(markup, /<polygon [^>]*points="0,16 0,0 16,8"/);
});
