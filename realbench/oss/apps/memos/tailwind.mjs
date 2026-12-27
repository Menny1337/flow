import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

// Run on a disposable, installed Memos copy before a labeled preprocessed build.
// Use the compiler and scanner pinned by the app, not the Vite build or its output.
export async function prepareMemosCss(root) {
  const web = resolve(root, 'web');
  const app = createRequire(join(web, 'package.json'));
  const tailwind = createRequire(app.resolve('@tailwindcss/vite'));
  const { compile } = tailwind('@tailwindcss/node');
  const { Scanner } = tailwind('@tailwindcss/oxide');
  const files = ['src/index.css', 'src/components/MemoEditor/edit/editor.css'];
  const outputs = [];
  for (const file of files) {
    const from = join(web, file);
    const input = readFileSync(from, 'utf8');
    assert.ok(input.includes(file === files[0] ? '@import "tailwindcss"' : '@reference'), `Expected original ${file}`);
    const compiler = await compile(input, {
      base: dirname(from), from, shouldRewriteUrls: true, onDependency() {},
    });
    const sources = [...compiler.sources];
    if (compiler.root !== 'none') {
      sources.push({ ...(compiler.root ?? { base: web, pattern: '**/*' }), negated: false });
    }
    const css = compiler.build(new Scanner({ sources }).scan());
    if (file === files[0]) {
      assert.ok(css.includes('.flex {') && css.includes('var(--mu-canvas)'), 'Missing Memos utilities or theme');
    }
    outputs.push([from, css]);
  }
  // The editor references the original main stylesheet, so compile both first.
  for (const [file, css] of outputs) writeFileSync(file, css);
  return 'Memos CSS preprocessed with the pinned Tailwind compiler and Oxide scanner before bundling.';
}
