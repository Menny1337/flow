import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const cli = fileURLToPath(new URL('../build/flow', import.meta.url));

function minify(t, source, mapped = false) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-minify-'));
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

test('a semicolonless declaration does not turn a following loop body into a binding pattern', t => {
  const source = `
    function scan(text) {
      const pattern = /a/g
      const indices = []
      let
        offset
        = 1,
        match
      while ((match = pattern.exec(text)) !== null) {
        const position = match.index
        indices.push(position + offset)
      }
      return indices
    }
    globalThis.result = scan('aba')
    export {};
  `;
  assert.deepEqual(minify(t, source).result, [1, 3]);
});

test('an unbraced for loop ends after its try statement, before the next binding', t => {
  const { result } = minify(t, `
    function collect(list) {
      const output = [];
      let first = list(1);
      for (let value of first) try { output.push(value) } catch (error) { throw error } let second = list(2);
      for (let value of second) try { throw value } catch { output.push(value) } finally { output.push(-value) } let third = list(3);
      for (let value of third) try { output.push(value) } finally { output.push(-value) }
      return output;
    }
    globalThis.result = collect(value => [value]);
  `);
  assert.deepEqual(result, [1, 2, -2, 3, -3]);
});

test('escaped identifiers retain bindings in functions and nested template expressions', t => {
  for (const mapped of [false, true]) {
    const { result } = minify(t, `
      function get() { const a = 42; return \\u0061; }
      const label = 'ok';
      globalThis.result = [get(), \`\${\\u006cabel}\`, la\\u{62}el];`, mapped);
    assert.deepEqual(result, [42, 'ok', 'ok']);
  }
});

test('local pruning keeps ASI boundaries before and after a dead arrow', t => {
  const { result } = minify(t, `
    function run() {
      const obj = {ok: 1}
      const dead = () => 42;
      (globalThis.result = []).push(obj.ok);
      const other = () => 0
      globalThis.result.push(2);
    }
    run();`);
  assert.deepEqual(result, [1, 2]);
});

test('unused initializers still throw on BigInt conversion and shadowed undefined', t => {
  for (const [body, error] of [
    ['const unused = +1n;', /BigInt/],
    ['const unused = undefined; const undefined = 1;', /before initialization/],
  ]) {
    assert.throws(() => minify(t, `function run(){${body}} run(); globalThis.result = true;`), error);
  }
});

test('ASI ends expression scopes before a function declaration and preserves loop assignments', t => {
  const source = `
    const value = x => x
    function first(input) { return value(input) }
    const letters = /[a-z]/g
    function clean(label) { return label.replace(letters, '') }
    first(0)
    function last(node) {
      let { next } = node
      while (next.next) ({ next } = next)
      return clean(next.label)
    }
    globalThis.result = last(first({next: {next: {label: 'end42'}}}))
    export {};
  `;
  assert.equal(minify(t, source).result, '42');
});

test('a ternary ending in an object retains the newline before the next statement', t => {
  const { result } = minify(t, `
    let item = globalThis.flag ? null : { text: 'before' }
    if (item) item = { text: 'after' }
    else item = null
    globalThis.result = item.text
  `);
  assert.equal(result, 'after');
});

test('a new line ends break and continue before a local reference', t => {
  const { result } = minify(t, `
    function collect(items) {
      const output = []
      outer: for (const item of items) {
        if (item < 0) continue outer
        if (item === 0) continue
        output.push(item)
        if (item > 3) break
        output.push('next')
      }
      return output
    }
    globalThis.result = collect([-1, 0, 1, 5])
  `);
  assert.deepEqual(result, [1, 'next', 5]);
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

test('nested var and function declarations do not reuse enclosing bindings', t => {
  const source = `
    function outer(value) {
      const label = 'outer';
      function inner(seed, value) {
        var value = seed + 1;
        function label() { return value; }
        return [label(), value, seed];
      }
      return [inner(3, 9), value, label];
    }
    globalThis.result = outer(10);
  `;
  for (const mapped of [false, true]) {
    assert.deepEqual(minify(t, source, mapped).result, [[4, 4, 3], 10, 'outer']);
  }
});

test('methods and static blocks own their vars even when the outer name is unused inside', t => {
  const { result } = minify(t, `
    function outer(value) {
      class View {
        static { let label = 'static'; var value = 1; this.label = label; }
        read() { const label = 'method'; var value = 2; return label; }
      }
      return [View.label, new View().read(), value];
    }
    globalThis.result = outer(10);
  `);
  assert.deepEqual(result, ['static', 'method', 10]);
});

test('a body var copies its own default parameter without changing the initializer closure', t => {
  const { result } = minify(t, `
    function outer(value) {
      function inner(value = 2, read = () => value) {
        var value;
        value += 1;
        return [value, read()];
      }
      return [inner(), inner(5), value];
    }
    globalThis.result = outer(10);
  `);
  assert.deepEqual(result, [[3, 2], [6, 5], 10]);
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

test('expression arrows do not turn following class fields into comma expressions', t => {
  const { result } = minify(t, `
    const readers = [() => 17], Selection = class extends Set {
      anchorKey;
      currentKey;
      select(value) { this.anchorKey = value; this.currentKey = value; }
    };
    const keys = new Selection();
    keys.select(readers[0]());
    globalThis.result = [Object.keys(keys), keys.anchorKey, keys.currentKey];
  `);
  assert.deepEqual(result, [['anchorKey', 'currentKey'], 17, 17]);
});

test('control keywords used as method names keep their function bodies', t => {
  const { result } = minify(t, `
    const input = { get for() { return 'label' } };
    class View { for(id) { return id + '-view' } }
    globalThis.result = new View().for(input.for);
  `);
  assert.equal(result, 'label-view');
});

test('calls to control-named properties keep the newline before the next statement', t => {
  const { result } = minify(t, `
    const key = 'count'
    const count = typeof Symbol === 'undefined' ? '__' + key : Symbol.for(key)
    const registry = { while(value) { return Symbol.keyFor(value) } }
    const name = registry?.while(count)
    globalThis.result = name
    module.exports = registry
  `);
  assert.equal(result, 'count');
});

test('a folded comma and newline keep both expressions in the loop scope', t => {
  const { result } = minify(t, `
    function finish(effects) {
      for (const effect of effects) {
        'pending' in effect && (effect.state = effect.pending);
        delete effect.pending;
      }
      return effects;
    }
    globalThis.result = finish([{ pending: 2 }, { state: 3 }]);
  `);
  assert.deepEqual(result, [{ state: 2 }, { state: 3 }]);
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

test('nested templates resolve captured and free names after multibyte text', t => {
  const source = `
    function format(outerValue) {
      return innerValue => \`\u{1F34E}:\${\`\u00E9:\${Math.max(outerValue, innerValue)}:\${outerValue}\`}\`;
    }
    globalThis.result = format(3)(7);
  `;
  for (const mapped of [false, true]) {
    const { result, script } = minify(t, source, mapped);
    assert.equal(result, '\u{1F34E}:\u00E9:7:3');
    assert.doesNotMatch(script, /outerValue|innerValue/);
  }
});
