import { assets } from './index.mjs';

const config = JSON.parse(process.argv[2]);
const { tool, root, entry, outdir, prod, mode, alias, define } = config;
if (tool === 'webpack' || tool === 'rspack') {
  const { session } = await import('./compiler.mjs');
  const instance = await session(config, false);
  try {
    await instance.rebuild();
  } finally {
    await instance.close();
  }
} else if (tool === 'vite') {
  const { build } = await import('vite');
  await build({
    root, mode, define, resolve: { alias }, configFile: false, envDir: false,
    css: { postcss: { plugins: [] } }, publicDir: false, logLevel: 'warn', base: './',
    build: {
      outDir: outdir, emptyOutDir: false, target: 'esnext', minify: prod, cssMinify: prod,
      assetsInlineLimit: 0, cssCodeSplit: false, sourcemap: false,
      rolldownOptions: {
        input: entry, moduleTypes: { '.js': 'jsx' },
        output: {
          entryFileNames: 'bundle.js',
          assetFileNames: asset => asset.names[0]?.endsWith('.css') ? 'bundle.css' : 'assets/[name]-[hash][extname]',
        },
      },
    },
  });
} else if (tool === 'rolldown') {
  const { build } = await import('rolldown');
  const { styles } = await import('./styles.mjs');
  await build({
    cwd: root, input: entry, platform: 'browser', resolve: { alias, conditionNames: [mode] },
    transform: { jsx: 'react-jsx', define },
    moduleTypes: { '.js': 'jsx', ...Object.fromEntries(Object.keys(assets).map(ext => [ext, 'asset'])) },
    plugins: [styles(prod)],
    onwarn(warning, warn) {
      if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
      warn(warning);
    },
    output: { dir: outdir, format: 'es', entryFileNames: 'bundle.js', minify: prod, sourcemap: false },
  });
} else throw new Error(`Unknown build API: ${tool}`);
