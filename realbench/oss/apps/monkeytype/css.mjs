import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function fontData(app, src) {
  const { Fonts } = app('tsx/cjs/api').require(join(src, 'ts/constants/fonts.ts'), import.meta.url);
  const fonts = [];
  for (const name of Object.keys(Fonts).sort()) {
    const { systemFont, fileName, weight = 400 } = Fonts[name];
    if (systemFont) continue;
    fonts.push(`"${name.replaceAll('_', ' ')}": ("src": "${fileName}", "weight": ${weight})`);
  }
  // Use the development font inputs, without the production subsetting plugins.
  return `$fonts: (${fonts.join(',')}); $previewFontsPath: "webfonts";`;
}

async function utilities(app, src, from) {
  const tailwind = createRequire(app.resolve('@tailwindcss/vite'));
  const { compile } = tailwind('@tailwindcss/node');
  const { Scanner } = tailwind('@tailwindcss/oxide');
  const compiler = await compile(readFileSync(from, 'utf8'), {
    from, base: dirname(from), shouldRewriteUrls: true, onDependency() {},
  });
  const sources = [{ base: src, pattern: '**/*', negated: false }, ...compiler.sources];
  return compiler.build(new Scanner({ sources }).scan());
}

// Run only on the installed current-tool copy. Stage frontend/static at the
// output root and use the existing realbench.html template for both build and dev.
export async function prepareMonkeytypeCss(root) {
  const frontend = resolve(root, 'frontend');
  const src = join(frontend, 'src');
  const output = join(frontend, 'static');
  const app = createRequire(join(frontend, 'package.json'));
  const template = join(src, 'realbench.html');
  let html = readFileSync(template, 'utf8');
  for (const name of ['index', 'vendor']) {
    html = html.replace(`href="styles/${name}.scss"`, `href="styles/${name}.css"`);
  }
  const sass = app('sass');
  const postcss = app('postcss')([app('autoprefixer')()]);
  const styles = join(output, 'styles');
  mkdirSync(styles, { recursive: true });
  for (const file of ['index.scss', 'tailwind.css', 'vendor.scss']) {
    const from = join(src, 'styles', file);
    const name = file.replace('.scss', '.css');
    assert.equal(html.split(`href="styles/${name}"`).length, 2, `Missing or repeated ${name} link`);
    const to = join(styles, name);
    let css;
    if (file === 'tailwind.css') {
      css = await utilities(app, src, from);
      assert.ok(css.includes('.theme-bubbles {'), 'Tailwind did not generate Monkeytype utilities');
    } else {
      let source = readFileSync(from, 'utf8');
      if (file === 'index.scss') {
        source = `${fontData(app, src)}\n${source}`;
      } else {
        // Sass preserves explicit .css imports. Inline the package in its
        // original layer so the browser never requests a bare specifier.
        const normalize = '@import "normalize.css" layer(normalize);';
        assert.ok(source.includes(normalize));
        source = source.replace(normalize, () => `@layer normalize {\n${readFileSync(app.resolve('normalize.css'), 'utf8')}\n}`);
      }
      css = sass.compileString(source, {
        url: pathToFileURL(from), loadPaths: [join(frontend, 'node_modules')],
        importers: [{
          findFileUrl(id) {
            return id === 'slim-select/styles' ? pathToFileURL(app.resolve(id)) : null;
          },
        }],
      }).css;
    }
    const result = await postcss.process(css, { from, to, map: false });
    writeFileSync(to, result.css);
  }
  const icons = join(output, 'webfonts-generated');
  mkdirSync(icons, { recursive: true });
  for (const file of ['fa-solid-900.woff2', 'fa-regular-400.woff2', 'fa-brands-400.woff2']) {
    copyFileSync(app.resolve(`@fortawesome/fontawesome-free/webfonts/${file}`), join(icons, file));
  }
  writeFileSync(template, html);
  return 'Monkeytype CSS preprocessed with pinned Sass, Tailwind and Autoprefixer. Full preview and Font Awesome fonts replace production subsets.';
}
