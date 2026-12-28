// Regression cases suggested by Neon, split by feature for useful diagnostics.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));

function verify(t, files, expected) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-cases-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir,name),text);
  const out = join(dir,'out');
  for (const flags of [[], ['--minify']]) {
    rmSync(out, {recursive:true, force:true});
    execFileSync(cli, ['build', join(dir,'main.ts'), '--outdir', out, ...flags],
      {env:{PATH:''}, timeout:10000});
    const ctx = {};
    runInNewContext(readFileSync(join(out,'bundle.js'),'utf8'), ctx, {timeout:1000});
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.result)), expected);
  }
}

test('cyclic module hoisting, live reads and snapshot default', t => verify(t, {
  'main.ts':`import initial, { n, bump, fromB } from './a';
    import { read } from './b';
    bump();
    globalThis.result = { initial, n, fromB, nested: read() };`,
  'a.ts':`import { label } from './b';
    export function tag(): string { return "A" }
    export let n = 1;
    export default n;
    export function bump() { n += 2 }
    export const fromB = label;`,
  'b.ts':`import initial, { tag, n } from './a';
    export const label = tag();
    export function read() { return { initial, n } }`
}, {initial:1, n:3, fromB:'A', nested:{initial:1,n:3}}));

test('type-only imports, shared value/type names, generics and satisfies', t => verify(t, {
  'main.ts':`import type { Marker } from "./ghost";
    import { Total, id } from "./number";
    const obj: Marker = { label: "ok" };
    const final: Total = Total + 1;
    const cfg = { price: 10 as number } satisfies { price: number };
    globalThis.result = [!!globalThis.ghost, obj.label, final, id<number>(1) < 5, cfg.price];`,
  'ghost.ts':`globalThis.ghost = true; export interface Marker { label: string }`,
  'number.ts':`export type Total = number;
    export const Total = 41;
    export function id<T>(value: T): T { return value; }`
}, [false,'ok',42,true,10]));

test('constructor parameter properties', t => verify(t, {
  'main.ts':`class Counter {
    constructor(public readonly base: number, private step = 2) {}
    next(): number { return this.base + this.step; }
  }
  globalThis.result = new Counter(10).next();`
},12));

test('separate lexical scopes, regex and division after delimiters', t => verify(t, {
  'main.ts':`import { first } from "./one";
    import { second } from "./two";
    globalThis.result = [first(), second()];`,
  'one.ts':`const label = "A";
    function outer(){ return label }
    export function first(label = "param"): { outer: string; label: string } {
      return { outer: outer(), label };
    }`,
  'two.ts':String.raw`const label = "B";
    const quotient = (function(){return 20})() / 4;
    let ok = false;
    if (true) {} /b/g.test("b") ? (ok = true) : (ok = false);
    const rec = {label:'prop'};
    export function second() {
      return [{label}, rec.label, {[label]:1}, quotient, ok, /\d+/.exec('v0.2')?.[0]];
    }`
}, [{outer:'A',label:'param'},[{label:'B'},'prop',{B:1},5,true,'0']]));

// Regression case from #684: paired default value snapshot vs live default alias.
test('export default value snapshot vs export { x as default } live alias', t => verify(t, {
  'main.ts':`import snapDefault, { x as snapX, inc as incSnap } from './snapshot';
    import aliasDefault, { x as aliasX, inc as incAlias } from './alias';
    const before = { snapDefault, snapX, aliasDefault, aliasX };
    incSnap();
    incAlias();
    globalThis.result = {
      before,
      after: { snapDefault, snapX, aliasDefault, aliasX },
    };`,
  'snapshot.ts':`export let x = 1;
    export default x;
    export function inc() { x += 1; }`,
  'alias.ts':`export let x = 1;
    export { x as default };
    export function inc() { x += 1; }`,
}, {
  before: { snapDefault: 1, snapX: 1, aliasDefault: 1, aliasX: 1 },
  after: { snapDefault: 1, snapX: 2, aliasDefault: 2, aliasX: 2 },
}));
