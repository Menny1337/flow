import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { bundle, transform } from 'lightningcss';

// Rolldown 1.6 has asset loaders but no CSS bundler. Keep CSS in the module
// graph so the final concatenation follows execution order, not load order.
export function styles(minify, current) {
  const sheets = new Map();
  return {
    name: 'realbench-lightningcss',
    load: {
      filter: { id: current?.sass ? /\.(?:css|s[ac]ss)$/ : /\.css$/ },
      async handler(id) {
        const emit = file => {
          const ref = this.emitFile({ type: 'asset', name: basename(file), source: readFileSync(file) });
          return this.getFileName(ref);
        };
        // Lightning CSS rejects the legacy media query in p5's primer-tooltips.
        if (current?.id === 'p5' && id.endsWith('/styles/main.scss')) {
          const { sassCss } = await import('./transforms.mjs');
          sheets.set(id, await sassCss(id, { minify, emit }));
          return { code: '', moduleType: 'js', moduleSideEffects: 'no-treeshake' };
        }
        const options = { filename: id, minify, cssModules: /\.module\.(css|s[ac]ss)$/.test(id), analyzeDependencies: true };
        const result = id.endsWith('.css') ? bundle(options)
          : transform({ ...options, code: Buffer.from(await (await import('./transforms.mjs')).sassCss(id)) });
        let css = result.code.toString();
        for (const dep of result.dependencies) {
          if (dep.type !== 'url') throw new Error(`Unsupported CSS dependency: ${dep.url ?? dep.type} in ${id}`);
          let url = dep.url;
          if (!/^(?:[a-z]+:|\/|#)/i.test(url)) {
            const [name] = url.split(/[?#]/);
            const file = resolve(dirname(dep.loc.filePath), decodeURIComponent(name));
            url = emit(file) + url.slice(name.length);
          }
          css = css.replaceAll(dep.placeholder, () => url);
        }
        sheets.set(id, css);
        let code = '';
        if (result.exports) {
          const names = {};
          for (const [key, value] of Object.entries(result.exports)) {
            if (value.composes.length) throw new Error(`CSS Modules composes is not supported: ${id}`);
            names[key] = value.name;
          }
          code = `export default ${JSON.stringify(names)};`;
        }
        return { code, moduleType: 'js', moduleSideEffects: 'no-treeshake' };
      },
    },
    generateBundle(_, output) {
      const css = [];
      for (const chunk of Object.values(output)) {
        if (chunk.type !== 'chunk') continue;
        for (const id of chunk.moduleIds) if (sheets.has(id)) css.push(sheets.get(id));
      }
      if (css.length) this.emitFile({ type: 'asset', fileName: 'bundle.css', source: css.join('\n') });
    },
  };
}
