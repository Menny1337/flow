import { assets, esbuildOptions } from './index.mjs';

export async function buildWorkers(config) {
  for (const { name, entry } of config.current.workers) {
    await buildEntry({ ...config, entry, worker: name, current: { ...config.current, css: [] } });
  }
}

if (import.meta.main) {
  const config = JSON.parse(process.argv[2]);
  if (config.current) await buildWorkers(config);
  await buildEntry(config);
}

async function buildEntry(config) {
  const { tool, root, entry, outdir, prod, mode, alias, define, current, worker } = config;
  const name = worker ?? 'bundle.js';
  const conditions = current?.conditions ?? [];
  const plugins = current ? await import('./transforms.mjs') : null;
  if (tool === 'webpack' || tool === 'rspack') {
    const { session } = await import('./compiler.mjs');
    const instance = await session(config, false);
    try {
      await instance.rebuild();
    } finally {
      await instance.close();
    }
  } else if (tool === 'esbuild') {
    const { build } = await import('esbuild');
    await build({
      ...esbuildOptions(config), plugins: [plugins.apiPlugin(config)],
      ...(worker && { entryNames: worker.slice(0, -3), splitting: false, format: 'iife' }),
    });
  } else if (tool === 'bun') {
    const result = await Bun.build({
      entrypoints: [entry], outdir, target: 'browser', format: worker ? 'iife' : 'esm',
      naming: { entry: worker ?? 'bundle.[ext]' }, minify: prod, splitting: !worker,
      define, conditions: [mode, ...conditions], loader: { '.js': 'jsx', ...assets },
      plugins: [plugins.apiPlugin(config)],
    });
    if (!result.success) throw new AggregateError(result.logs, 'Bun build failed');
    for (const message of result.logs) console.warn(message);
  } else if (tool === 'vite') {
    const { build } = await import('vite');
    await build({
      root, mode, define, resolve: { alias, ...(current && { conditions: ['module', 'browser', mode, ...conditions] }) },
      plugins: plugins?.rollPlugins(config), configFile: false, envDir: false,
      ...(current && !current.solid && { oxc: { jsx: { runtime: 'automatic' } } }),
      css: { postcss: { plugins: [] } }, publicDir: false, logLevel: 'warn', base: current ? '/' : './',
      build: {
        outDir: outdir, emptyOutDir: false, target: 'esnext', minify: prod, cssMinify: prod,
        assetsInlineLimit: 0, cssCodeSplit: false, sourcemap: false,
        rolldownOptions: {
          input: entry, moduleTypes: { '.js': 'jsx' },
          output: {
            entryFileNames: name, ...(worker && { format: 'iife', codeSplitting: false }),
            assetFileNames: asset => asset.names[0]?.endsWith('.css') ? 'bundle.css' : 'assets/[name]-[hash][extname]',
          },
        },
      },
    });
  } else if (tool === 'rolldown') {
    const { build } = await import('rolldown');
    const { styles } = await import('./styles.mjs');
    await build({
      cwd: root, input: entry, platform: 'browser', resolve: { alias, conditionNames: [mode, ...conditions] },
      transform: { jsx: 'react-jsx', define },
      moduleTypes: { '.js': 'jsx', ...Object.fromEntries(Object.keys(assets).map(ext => [ext, 'asset'])) },
      plugins: [...(plugins?.rollPlugins(config) ?? []), styles(prod, current?.sass)],
      onwarn(warning, warn) {
        if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
        warn(warning);
      },
      output: { dir: outdir, format: worker ? 'iife' : 'es', entryFileNames: name, minify: prod, sourcemap: false,
        ...(worker && { codeSplitting: false }) },
    });
  } else throw new Error(`Unknown build API: ${tool}`);
}
