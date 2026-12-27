import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { checkOutputPath } from '../../build.mjs';

// Only call on the current lane's private copy, never the cached or upstream app.
export async function prepareP5Icons({ isolatedRoot }) {
  const client = join(isolatedRoot, 'client');
  const images = join(client, 'images');
  checkOutputPath(isolatedRoot, images);
  const require = createRequire(join(isolatedRoot, 'package.json'));
  const { parse } = require('@babel/parser');
  const runLoaders = promisify(require('loader-runner').runLoaders);
  const { rules } = require('./webpack/config.prod.js').module;
  const svg = rules.find(rule => rule.test.test('icon.svg'));
  const { loader, options } = svg.oneOf.find(rule => rule.use?.loader === '@svgr/webpack').use;
  const icons = new Set();

  for (const item of readdirSync(client, { recursive: true, withFileTypes: true })) {
    if (!item.isFile() || !/\.[jt]sx?$/.test(item.name) || item.name.endsWith('.d.ts')) continue;
    const file = join(item.parentPath, item.name);
    const source = readFileSync(file, 'utf8');
    if (!source.includes('.svg')) continue;
    const { program } = parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
    let edited = source;
    // Insert suffixes from right to left so offsets still refer to the original source.
    for (const node of program.body.reverse()) {
      if (node.type !== 'ImportDeclaration') continue;
      const specifier = node.source.value;
      if (!specifier.startsWith('.') || !/\.svg(?:\.mjs)?$/.test(specifier)) continue;
      const resource = resolve(item.parentPath, specifier.replace(/\.mjs$/, ''));
      assert.equal(dirname(resource), images, `Unexpected p5 icon: ${specifier}`);
      icons.add(resource);
      if (specifier.endsWith('.svg')) {
        const end = node.source.end - 1;
        edited = `${edited.slice(0, end)}.mjs${edited.slice(end)}`;
      }
    }
    if (edited !== source) {
      assert.equal(lstatSync(file).nlink, 1, `Refusing to edit shared source: ${file}`);
      writeFileSync(file, edited);
    }
  }

  assert.ok(icons.size, 'No p5 component imports found');
  for (const resource of icons) {
    const { result: [code] } = await runLoaders({
      resource, loaders: [require.resolve(loader)], context: { getOptions: () => options },
    });
    const output = `${resource}.mjs`;
    if (existsSync(output)) assert.equal(readFileSync(output, 'utf8'), code, `Unexpected module: ${output}`);
    else writeFileSync(output, code, { flag: 'wx' });
  }
  return `Current only: prepare ${icons.size} bare SVG icons as React modules with p5's @svgr/webpack production rule. Leave ?byUrl and ?byContent unchanged.`;
}
