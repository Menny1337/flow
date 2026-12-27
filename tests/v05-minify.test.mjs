import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/vein', import.meta.url));

function minify(t, source, mapped = false) {
  const dir = mkdtempSync(join(tmpdir(), 'vein-minify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, 'main.js');
  const out = join(dir, 'out');
  writeFileSync(entry, source);
  execFileSync(cli, ['build', entry, '--outdir', out, '--minify', ...(mapped ? ['--sourcemap'] : [])],
    { cwd: dir, env: { PATH: '' }, timeout: 10_000 });
  const script = readFileSync(join(out, 'bundle.js'), 'utf8');
  const ctx = {};
  runInNewContext(script, ctx, { timeout: 1000 });
  const map = mapped && JSON.parse(readFileSync(join(out, 'bundle.js.map'), 'utf8'));
  return { script, result: JSON.parse(JSON.stringify(ctx.result)), map };
}

test('minified conditionals and quoted accessors keep their statement and binding scopes', t => {
  const { result } = minify(t, `
    function describe(enabled, choice) {
      let label = '';
      if (enabled) {
        label = 'on:';
        if (choice) label += 'first'; else label += 'second';
      }
      if (enabled) {
        label += '/';
        if (choice || label === '') label += 'selected';
      }
      return { get "data-label"() { return (label); } };
    }
    globalThis.result = [describe(false, true), describe(true, true), describe(true, false)];
  `);
  assert.deepEqual(result, [{ 'data-label': '' }, { 'data-label': 'on:first/selected' }, { 'data-label': 'on:second/' }]);
});

test('strict single-use functions compact without changing arguments or mapped names', t => {
  const source = `
    function calculate(initialValue) {
      let runningTotal = initialValue;
      runningTotal += 2;
      return [runningTotal, arguments[0]];
    }
    const computed = calculate(5);
    globalThis.result = computed;
    export {};
  `;
  const { script, result } = minify(t, source);
  assert.deepEqual(result, [7, 5]);
  assert.match(script, /const \w+=function\(\w+\)\{/);
  assert.doesNotMatch(script, /let /);
  const mapped = minify(t, source, true);
  assert.deepEqual(mapped.result, result);
  for (const name of ['calculate', 'initialValue', 'runningTotal']) {
    assert.ok(mapped.map.names.includes(name), name);
  }
});

test('strict rewrites respect extra references, direct eval and sloppy arguments', t => {
  const strict = minify(t, `
    "use strict";
    function capture(inputValue) {
      let localValue = inputValue;
      localValue++;
      return () => [localValue, inputValue];
    }
    const saved = capture(2);
    globalThis.result = [saved(), capture(8)()];
    module.exports = saved;
  `);
  assert.deepEqual(strict.result, [[3, 2], [9, 8]]);
  const sloppy = minify(t, `
    (function(){"use strict";})();
    function change(inputValue) {
      let localValue = inputValue;
      localValue++;
      return [localValue, arguments[0]];
    }
    const saved = change(2);
    globalThis.result = saved;
    module.exports = saved;
  `);
  assert.deepEqual(sloppy.result, [3, 2]);
  const dynamic = minify(t, `
    "use strict";
    function probe(inputValue) {
      let localValue = inputValue;
      return eval("probe.name + ':' + inputValue + ':' + localValue");
    }
    const saved = probe(3);
    globalThis.result = saved;
    module.exports = saved;
  `);
  assert.equal(dynamic.result, 'probe:3:3');
});

test('hoisted var names stay distinct from lexical bindings around each declaration', t => {
  const { result } = minify(t, `
    function dispatch() {
      if (globalThis) {
        const first = 'first';
        if (globalThis) { var read = () => first; }
      }
      const before = read();
      if (globalThis) {
        let handler = () => detail;
        var read = handler;
        const detail = 'second';
      }
      return [before, read()];
    }
    globalThis.result = dispatch();
  `);
  assert.deepEqual(result, ['first', 'second']);
});

test('catch parameters reserve names in the handler without hiding hoisted vars', t => {
  const { result } = minify(t, `
    function recover() {
      try { throw new Error('offline'); }
      catch (unused) {
        let fallback = 'cached';
        var response = fallback;
      }
      return response;
    }
    globalThis.result = recover();
  `);
  assert.equal(result, 'cached');
});

test('unused default parameters cannot collide with lexical names in the function body', t => {
  const { result } = minify(t, `
    function describe({ message } = {}) {
      let detail = 'offline';
      return detail;
    }
    globalThis.result = describe();
  `);
  assert.equal(result, 'offline');
});

test('a var initializer with the catch parameter name writes to the caught binding', t => {
  const { result } = minify(t, `
    function recover() {
      var status = 'outer';
      try { throw 'error'; }
      catch (status) {
        var status = 'handled';
        var inside = status;
      }
      return [status, inside];
    }
    globalThis.result = recover();
  `);
  assert.deepEqual(result, ['outer', 'handled']);
});

test('sharing null preserves property keys, globals and captured bindings', t => {
  const { script, result } = minify(t, `
    "use strict";
    const record = { count: 1, null: "key" };
    const methods = { count: 2, null() { return "method"; } };
    const items = [${Array(64).fill('null').join(',')}];
    function reader(outerValue) {
      return innerValue => [outerValue, innerValue, items.every(item => item === null), typeof e];
    }
    globalThis.result = [record.null, methods.null(), reader(3)(4)];
    module.exports = items;
  `);
  assert.deepEqual(result, ['key', 'method', [3, 4, true, 'undefined']]);
  assert.doesNotMatch(script, /null,null,null/);
});

test('folded token runs retain regexes, template captures, ASI and adjacent keywords', t => {
  const { result } = minify(t, `
    const output = [];
    function collect(longName) {
      if (longName) { output.push(/x/.test(longName)); } else{output.push(false);}
      output.push(\`value:\${longName}\`, 0.5, true);
      return
      /ignored/.test(longName);
    }
    collect("x");
    collect("");
    globalThis.result = output;
  `);
  assert.deepEqual(result, [true, 'value:x', 0.5, true, false, 'value:', 0.5, true]);
});
