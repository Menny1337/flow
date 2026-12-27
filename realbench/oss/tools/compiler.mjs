import { createRequire } from 'node:module';
import { assets } from './index.mjs';

const require = createRequire(import.meta.url);
const assetPattern = new RegExp(`\\.(${Object.keys(assets).map(ext => ext.slice(1)).join('|')})$`, 'i');

export async function compiler(config, cache, plugins = []) {
  const { tool, root, entry, outdir, prod, mode, alias, define, current, worker } = config;
  const rspack = tool === 'rspack';
  const compile = rspack ? (await import('@rspack/core')).rspack : (await import('webpack')).default;
  function swc(test, parser) {
    return {
      test, loader: rspack ? 'builtin:swc-loader' : require.resolve('swc-loader'),
      options: {
        ...(!rspack && { swcrc: false, configFile: false }),
        jsc: { parser, target: 'esnext', transform: { react: { runtime: 'automatic', development: false } } },
      },
    };
  }
  const extra = [];
  if (current) {
    for (const [key, path] of Object.entries(current.virtual)) {
      plugins.push(new compile.NormalModuleReplacementPlugin(new RegExp(`^${RegExp.escape(key)}$`), path));
    }
    const { scriptFilter } = await import('./transforms.mjs');
    const filter = scriptFilter(config);
    if (filter) extra.push({ test: filter, enforce: 'pre', loader: require.resolve('./current-loader.mjs'), options: config });
    if (current.sass) extra.push({
      test: /\.s[ac]ss$/, type: 'css/auto', parser: { namedExports: false },
      loader: require.resolve('./current-loader.mjs'),
    });
  }
  return compile({
    context: root, entry, mode, target: worker ? 'webworker' : 'web', devtool: false, cache,
    infrastructureLogging: { level: 'error' }, stats: 'errors-warnings',
    optimization: { minimize: prod, nodeEnv: false },
    output: {
      path: outdir, filename: worker ?? 'bundle.js', cssFilename: 'bundle.css',
      chunkFilename: '[id].[contenthash].js', cssChunkFilename: '[id].[contenthash].css',
      publicPath: current ? '/' : './',
    },
    resolve: { alias, extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'],
      ...(current && { conditionNames: [...current.conditions, '...'], extensionAlias: { '.js': ['.js', '.ts', '.tsx'] } }) },
    plugins: [new compile.DefinePlugin(define), ...plugins],
    experiments: { css: true },
    module: { rules: [
      ...extra,
      { test: /\.[cm]?[jt]sx?$/, resolve: { fullySpecified: false } },
      swc(/\.tsx$/, { syntax: 'typescript', tsx: true }),
      swc(/\.[cm]?ts$/, { syntax: 'typescript' }),
      { ...swc(/\.jsx?$/, { syntax: 'ecmascript', jsx: true }), exclude: /node_modules\/.*\.js$/ },
      { oneOf: [
        ...(current ? [
          { resourceQuery: /^\?(byContent|inline)$/, type: 'asset/source' },
          { resourceQuery: /^\?(byUrl|url)$/, type: 'asset/resource' },
        ] : []),
        { test: /\.css$/, type: 'css/auto', parser: { namedExports: false } },
        { test: assetPattern, type: 'asset/resource' },
      ] },
    ] },
  });
}

export function closeCompiler(instance) {
  return new Promise((resolve, reject) => instance.close(err => err ? reject(err) : resolve()));
}

export async function session(config, cache) {
  const instance = await compiler(config, cache);
  return {
    rebuild: (changes) => new Promise((resolve, reject) => instance.run((err, stats) => {
      if (err) reject(err);
      else if (stats.hasErrors()) reject(new Error(stats.toString('errors-only')));
      else {
        if (stats.hasWarnings()) console.warn(stats.toString('errors-warnings'));
        resolve();
      }
    }, config.tool === 'rspack' ? changes : undefined)),
    close: () => closeCompiler(instance),
  };
}
