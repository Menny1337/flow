import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { makeProject, runBuild } from './project.mjs';
import { decodeSourceMapV3 } from './source-map.mjs';

const modes = [
  ['default', []],
  ['mapped', ['--sourcemap']],
  ['minified', ['--minify']],
  ['minified-mapped', ['--minify', '--sourcemap']],
];

function build(t, source, check) {
  const { dir } = makeProject(t, { 'main.ts': source });
  for (const [name, flags] of modes) {
    const out = join(dir, name);
    runBuild(dir, 'main.ts', ['--outdir', out, ...flags]);
    const script = join(out, 'bundle.js');
    const syntax = spawnSync(process.execPath, ['--check', script], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${name}: ${syntax.stderr}`);
    const code = readFileSync(script, 'utf8');
    const context = {};
    runInNewContext(code, context, { timeout: 1000 });
    const map = flags.includes('--sourcemap') && JSON.parse(readFileSync(`${script}.map`, 'utf8'));
    if (map) {
      assert.ok(map.sources.some(path => path.endsWith('/main.ts') || path === 'main.ts'));
      assert.ok(map.sourcesContent.includes(source));
      assert.ok(decodeSourceMapV3(map).length);
    }
    check({ name, code, context, map });
  }
}

test('class index signatures disappear without consuming computed fields or methods', t => {
  const source = [
    'export class Model {',
    '  [key: string]: {',
    '    value: string;',
    '  };',
    '}',
    'const key = "field";',
    'class Mixed {',
    '  static readonly [id: number]: string;',
    '  [name: string]: unknown',
    '  [key]: number = 42;',
    '  [index: symbol]: unknown',
    '  ["extra"];',
    '  [key === "field" ? "read" : "other"]() { return this[key]; }',
    '}',
    'globalThis.result = [new Model(), new Mixed()];',
  ].join('\n');
  build(t, source, ({ context: { result: [model, mixed] } }) => {
    assert.deepEqual(Object.keys(model), []);
    assert.deepEqual(Object.keys(mixed), ['field', 'extra']);
    assert.equal(mixed.read(), 42);
  });
});

test('optional class members keep field slots and method bodies without changing expressions', t => {
  const source = `
    export interface Converter { failureConverter?(error: any, args?: any): any; }
    class Model implements Converter {
      assignedTo?;
      typed?: number;
      failureConverter?(error: any, args?: any) { return args?.convert?.(error) ?? error; }
      identity?<T>(value: T): T { return value; }
      chosen = this.typed ? (1) : 2;
      finalField?
    }
    globalThis.result = new Model();
  `;
  build(t, source, ({ context: { result } }) => {
    assert.deepEqual(Object.keys(result), ['assignedTo', 'typed', 'chosen', 'finalField']);
    assert.equal(result.chosen, 2);
    assert.equal(result.failureConverter('x'), 'x');
    assert.equal(result.failureConverter('x', { convert: x => x + '!' }), 'x!');
    assert.equal(result.identity(42), 42);
  });
});

test('class overloads with generic defaults and no semicolons emit valid JavaScript in every mode', async t => {
  const source = [
    'class Service {',
    '  request<T = any>(config: unknown, mode: true): Promise<T>',
    '  request<T = any>(config: unknown, mode?: false): Promise<string>',
    '  request<T = any>(config: unknown, mode?: boolean): Promise<T | string> { return Promise.resolve(mode ? config as T : "ok"); }',
    '  next(): string { return "next"; }',
    '  get(value: string): string | undefined',
    '  get(value: any) { return value || undefined; }',
    '  post<T = any>(value: T): Promise<T | undefined>',
    '  post<T = any>(value: T | undefined): Promise<T | undefined> { return Promise.resolve(value); }',
    '  field = "field"',
    '}',
    'globalThis.result = new Service();',
  ].join('\n');
  const results = [];
  build(t, source, ({ name, code, context, map }) => {
    assert.equal(code.match(/\brequest\s*\(/g).length, 1, name);
    assert.doesNotMatch(code, /Promise<|T = any|mode\??:|config:/, name);
    assert.equal(context.result.next(), 'next');
    assert.equal(context.result.field, 'field');
    results.push(Promise.all([
      context.result.request('value', true), context.result.request('unused', false),
      context.result.get('get'), context.result.get(''), context.result.post('post'), context.result.post(undefined),
    ]));
    if (map) {
      const line = source.split('\n').findIndex(text => text.includes('next()'));
      assert.ok(decodeSourceMapV3(map).some(mapping => mapping.origLine === line &&
        map.sourcesContent[mapping.srcIdx].split('\n')[mapping.origLine].includes('next()')));
    }
  });
  for (const result of await Promise.all(results)) assert.deepEqual(result, ['value', 'ok', 'get', undefined, 'post', undefined]);
});

test('adjacent class overloads preserve constructors, member modifiers and implementation bodies', async t => {
  const source = [
    'class Service {',
    '  constructor(value: string)',
    '  constructor(value: any) { this.value = value; }',
    '  static async fetch(value: string): Promise<string>',
    '  static async fetch(value: any) { return value; }',
    '  private *items(value: number): Generator<number>',
    '  private *items(value: any) { yield value; }',
    '  noType(value: string)',
    '  noType(value: any) { return value; }',
    '  ["quoted"](value: string): string',
    '  ["quoted"](value: any) { return value; }',
    '  #privateMethod(value: string): string',
    '  #privateMethod(value: any) { return value; }',
    '  plain(): string',
    '  { return "plain"; }',
    '  get label(): string { return this.value; }',
    '  set label(value: string) { this.value = value; }',
    '  read(value: string): string;',
    '  read(value: any) { return this.#privateMethod(value); }',
    '  initializer =',
    '    (() => "initializer")()',
    '  field = () => "field"',
    '}',
    'const service = new Service("start");',
    'service.label = "updated";',
    'globalThis.result = [service.label, service.noType("no-type"), service["quoted"]("quoted"),',
    '  service.plain(), service.read("private"), service.field(), [...service.items(7)],',
    '  Service.fetch("async"), "mapped-marker", service.initializer];',
  ].join('\n');
  const results = [];
  build(t, source, ({ name, code, context, map }) => {
    assert.doesNotMatch(code, /value: string|value: any|Generator<|Promise<|private \*/, name);
    assert.equal(code.match(/\bfetch\s*\([^)]*\)\s*\{/g).length, 1, name);
    assert.equal(code.match(/\bitems\s*\([^)]*\)\s*\{/g).length, 1, name);
    assert.equal(code.match(/\bplain\s*\([^)]*\)\s*\{/g).length, 1, name);
    results.push(Promise.all(Array.from(context.result)));
    if (map) {
      const line = source.split('\n').findIndex(text => text.includes('mapped-marker'));
      assert.ok(decodeSourceMapV3(map).some(mapping => mapping.origLine === line &&
        map.sourcesContent[mapping.srcIdx].split('\n')[mapping.origLine].includes('mapped-marker')));
    }
  });
  for (const result of await Promise.all(results)) {
    assert.deepEqual(JSON.parse(JSON.stringify(result)),
      ['updated', 'no-type', 'quoted', 'plain', 'private', 'field', [7], 'async', 'mapped-marker', 'initializer']);
  }
});

test('exported and local function overloads without semicolons do not leak return types', async t => {
  const source = [
    'type TableFiltersReturnValue = string;',
    'export function useTableFilters(options: string): TableFiltersReturnValue',
    'export function useTableFilters(options: number): number',
    'export function useTableFilters(options: any) { return String(options); }',
    'function local(value: string): string',
    'function local(value: any) { return value; }',
    'async function lookup(value: string): Promise<string>',
    'async function lookup(value: any) { return value; }',
    'export function useFilters(options: { query?: string }): string',
    'export function useFilters(options: { query: string }): string',
    'export function useFilters(options: { query?: string }): string { return options.query ?? ""; }',
    'globalThis.result = [useTableFilters("filter"), useTableFilters(42), local("local"), lookup("async"),',
    '  useFilters({}), useFilters({ query: "query" })];',
  ].join('\n');
  const results = [];
  build(t, source, ({ name, code, context }) => {
    assert.doesNotMatch(code, /TableFiltersReturnValue|options:|value:|Promise</, name);
    results.push(Promise.all(Array.from(context.result)));
  });
  for (const result of await Promise.all(results)) assert.deepEqual(result, ['filter', '42', 'local', 'async', '', 'query']);
});
