import { createRequire } from 'node:module';
import { assets } from './index.mjs';

const require = createRequire(import.meta.url);
const assetPattern = new RegExp(`\\.(${Object.keys(assets).map(ext => ext.slice(1)).join('|')})$`, 'i');

export async function compiler({ tool, root, entry, outdir, prod, mode, alias, define }, cache, plugins = []) {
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
  return compile({
    context: root, entry, mode, target: 'web', devtool: false, cache,
    infrastructureLogging: { level: 'error' }, stats: 'errors-warnings',
    optimization: { minimize: prod, nodeEnv: false },
    output: {
      path: outdir, filename: 'bundle.js', cssFilename: 'bundle.css',
      chunkFilename: '[id].[contenthash].js', cssChunkFilename: '[id].[contenthash].css',
      publicPath: './',
    },
    resolve: { alias, extensions: ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.json'] },
    plugins: [new compile.DefinePlugin(define), ...plugins],
    experiments: { css: true },
    module: { rules: [
      { test: /\.[cm]?[jt]sx?$/, resolve: { fullySpecified: false } },
      swc(/\.tsx$/, { syntax: 'typescript', tsx: true }),
      swc(/\.[cm]?ts$/, { syntax: 'typescript' }),
      { ...swc(/\.jsx?$/, { syntax: 'ecmascript', jsx: true }), exclude: /node_modules\/.*\.js$/ },
      { test: /\.css$/, type: 'css/auto', parser: { namedExports: false } },
      { test: assetPattern, type: 'asset/resource' },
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
