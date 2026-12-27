import { existsSync, globSync, readFileSync } from 'node:fs';
import { createRequire, SourceMap } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Only transform the modules that supply an entry, an import query, or a compiler macro.
export function scriptFilter({ entry, current }) {
  const patterns = [];
  if (current.css.length || current.jsAsJsx) patterns.push(`^${RegExp.escape(entry)}$`);
  if (current.id === 'actual') patterns.push('/desktop-client/src/(browser-preload\\.js|languages\\.ts)$');
  if (current.id === 'memos') patterns.push('/components/map/positron\\.ts$');
  if (current.solid) patterns.push('\\.[jt]sx$');
  return patterns.length ? new RegExp(patterns.join('|')) : null;
}

function replace(source, pattern, replacement) {
  if (!pattern.test(source)) throw new Error(`Prepared app no longer matches ${pattern}`);
  return source.replace(pattern, replacement);
}

export function transformSource(code, file, { current, entry, tool, root }) {
  if (file === entry && current.css.length) {
    const imports = current.css.map(path => `import ${JSON.stringify('./' + relative(dirname(file), path))};`);
    code = imports.join('\n') + '\n' + code;
  }
  if (current.solid && tool !== 'vite' && /\.[jt]sx$/.test(file)) {
    const plugin = createRequire(createRequire(entry).resolve('vite-plugin-solid'));
    code = plugin('@babel/core').transformSync(code, {
      filename: file, babelrc: false, configFile: false, parserOpts: { plugins: ['jsx', 'typescript'] },
      presets: [[plugin('babel-preset-solid'), { generate: 'dom' }]],
    }).code;
  }
  if (current.id === 'memos' && file.endsWith('/components/map/positron.ts')) {
    code = replace(code, /import workerUrl from "maplibre-gl\/dist\/maplibre-gl-worker\.mjs\?worker&url";/,
      'const workerUrl = "/maplibre-worker.js";');
  }
  if (current.id === 'actual' && file.endsWith('/desktop-client/src/browser-preload.js')) {
    code = replace(code, /import SharedBrowserServerWorker from '\.\/shared-browser-server\.ts\?sharedworker';/,
      `function SharedBrowserServerWorker(options) { return new SharedWorker('/shared-browser-server.js', options); }`);
    code = replace(code, /new URL\('\.\/browser-server\.js', import\.meta\.url\)/,
      `new URL('/browser-server.js', globalThis.location.href)`);
  }
  if (current.id === 'actual' && file.endsWith('/desktop-client/src/languages.ts')) {
    const cwd = join(root, 'packages/desktop-client');
    const files = globSync('locale/*.json', { cwd, exclude: ['locale/*_old.json'] }).sort();
    const entries = files.map(name => `${JSON.stringify('/' + name)}: () => import(${JSON.stringify('../' + name)})`);
    code = replace(code, /import\.meta\.glob\(\[\s*'\/locale\/\*\.json',\s*'!\/locale\/\*_old\.json',?\s*\]\)/,
      `{${entries.join(',')}}`);
  }
  return code;
}

export async function sassCss(file, { watch, minify, emit } = {}) {
  const sass = await import('sass');
  const loadPaths = createRequire(file).resolve.paths('sass').filter(existsSync);
  const result = sass.compile(file, {
    loadPaths, sourceMap: true, style: minify ? 'compressed' : 'expanded',
    quietDeps: true, silenceDeprecations: ['import', 'global-builtin'],
    importers: [{ findFileUrl(name) {
      if (!name.startsWith('~')) return null;
      const path = createRequire(file).resolve(name.slice(1) + '.css');
      return pathToFileURL(path);
    } }],
  });
  if (watch) for (const url of result.loadedUrls) watch(fileURLToPath(url));
  // Package CSS pulled in by @use can contain paths relative to the package
  // rather than to the application SCSS entry. Keep the original font URLs.
  const map = new SourceMap(result.sourceMap);
  return result.css.split('\n').map((line, index) =>
    line.replace(/url\((['"]?)(\.[^'")]+)\1\)/g, (match, quote, url, column) => {
      const { originalSource } = map.findEntry(index, column);
      const [name] = url.split(/[?#]/);
      const source = originalSource ? fileURLToPath(originalSource) : file;
      const target = resolve(dirname(source), name);
      const fromSource = originalSource && existsSync(target);
      if (!emit && !fromSource) return match;
      const asset = emit ? emit(fromSource ? target : resolve(dirname(file), name)) : './' + relative(dirname(file), target);
      return `url(${quote}${asset}${url.slice(name.length)}${quote})`;
    })).join('\n');
}

export function apiPlugin(config) {
  const { current, tool, alias } = config;
  const filter = scriptFilter(config);
  return {
    name: 'realbench-inputs',
    setup(build) {
      if (tool === 'bun' && Object.keys(alias).length) {
        const keys = Object.keys(alias).sort((a, b) => b.length - a.length);
        build.onResolve({ filter: new RegExp(`^(${keys.map(RegExp.escape).join('|')})(/|$)`) }, ({ path }) => {
          const key = keys.find(k => path === k || path.startsWith(k + '/'));
          return { path: Bun.resolveSync(alias[key] + path.slice(key.length), config.root) };
        });
      }
      if (filter) build.onLoad({ filter }, ({ path }) => ({
        contents: transformSource(readFileSync(path, 'utf8'), path, config),
        loader: path.endsWith('.tsx') ? 'tsx' : path.endsWith('.ts') ? 'ts' : 'jsx',
      }));
      if (current.sass) build.onLoad({ filter: /\.s[ac]ss$/ }, async ({ path }) => ({
        contents: await sassCss(path), loader: 'css', ...(tool === 'esbuild' && { resolveDir: dirname(path) }),
      }));
      build.onResolve({ filter: /\.(svg|json|css)\?(byUrl|byContent|inline|url)$/ }, ({ path, importer }) => {
        const [name, query] = path.split('?');
        const namespace = query === 'byUrl' || query === 'url' ? 'file' : 'text';
        return { path: createRequire(importer).resolve(name), namespace: `realbench-${namespace}` };
      });
      for (const loader of ['file', 'text']) {
        build.onLoad({ filter: /.*/, namespace: `realbench-${loader}` }, ({ path }) => ({
          contents: readFileSync(path), loader,
        }));
      }
    },
  };
}

export function rollPlugins(config) {
  const { current, tool, entry } = config;
  const filter = scriptFilter(config);
  const plugins = [];
  if (current.solid && tool === 'vite') {
    const solid = createRequire(entry)('vite-plugin-solid');
    plugins.push(solid());
  }
  if (current.sass && tool === 'vite') plugins.push({
    name: 'realbench-sass', enforce: 'pre',
    async resolveId(source, importer) {
      if (!/\.s[ac]ss$/.test(source)) return;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (resolved) return resolved.id + '.css';
    },
    load(id) {
      if (/\.s[ac]ss\.css$/.test(id)) return sassCss(id.slice(0, -4), { watch: file => this.addWatchFile(file) });
    },
  });
  if (filter) plugins.push({
    name: 'realbench-inputs', enforce: 'pre',
    async transform(source, id) {
      if (!filter.test(id)) return;
      const code = transformSource(source, id, config);
      if (tool === 'vite' && current.jsAsJsx && id === entry) {
        const { transformWithOxc } = await import('vite');
        return transformWithOxc(code, id, { lang: 'jsx', jsx: { runtime: 'automatic' } });
      }
      return code;
    },
  });
  plugins.push({
    name: 'realbench-resolve', enforce: 'pre',
    resolveId(source, importer) {
      if (Object.hasOwn(current.virtual, source)) return current.virtual[source];
      if (tool === 'vite' && /\.svg\?by(?:Content|Url)$/.test(source)) {
        const [file, query] = source.split('?');
        return createRequire(importer).resolve(file) + (query === 'byUrl' ? '?url' : '?raw');
      }
    },
    load(id) {
      if (tool !== 'rolldown' || !/\.(svg|json|css)\?(byUrl|byContent|inline|url)$/.test(id)) return;
      const [file, query] = id.split('?');
      let value;
      if (query === 'url' || query === 'byUrl') {
        const ref = this.emitFile({ type: 'asset', name: basename(file), source: readFileSync(file) });
        value = '/' + this.getFileName(ref);
      } else value = readFileSync(file, 'utf8');
      return { code: `export default ${JSON.stringify(value)};`, moduleType: 'js' };
    },
  });
  return plugins;
}
