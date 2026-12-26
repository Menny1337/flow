// One compiler invocation per Node process. Load only the selected package.
const [, , tool, entry, dir, mode = 'development'] = process.argv;
const prod = mode === 'production';
if (tool === 'rolldown') {
  const { build } = await import('../benchmarks/node_modules/rolldown/dist/index.mjs');
  await build({
    input: entry, platform: 'browser',
    transform: { jsx: 'react-jsx', define: { 'process.env.NODE_ENV': JSON.stringify(prod ? 'production' : 'development') } },
    moduleTypes: { '.css': 'copy', '.svg': 'asset' },
    output: { dir, format: 'iife', entryFileNames: 'bundle.js', minify: prod, sourcemap: false },
  });
} else if (tool === 'rspack') {
  const { rspack } = await import('../benchmarks/node_modules/@rspack/core/dist/index.js');
  const options = {
    entry, target: 'web', mode: prod ? 'production' : 'development', cache: false, devtool: false,
    optimization: { minimize: prod },
    output: { path: dir, filename: 'bundle.js', publicPath: './' },
    resolve: { extensions: ['.tsx', '.ts', '.js', '.json'] },
    experiments: { css: true },
    module: { rules: [
      { test: /\.tsx?$/, loader: 'builtin:swc-loader', options: { jsc: {
        parser: { syntax: 'typescript', tsx: true },
        target: 'esnext', transform: { react: { runtime: 'automatic', development: false } },
      } } },
      { test: /\.css$/, type: 'css' },
      { test: /\.svg$/, type: 'asset/resource' },
    ] },
  };
  rspack(options, (error, stats) => {
    if (error) throw error;
    if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true }));
  });
} else throw new Error('Unknown adapter');
