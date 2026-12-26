// This process loads only the requested Node API and exits after one build.
import { join } from 'node:path'

const [, , tool, entry, outdir, mode = 'default'] = process.argv
const minify = mode === 'minify'
const file = join(outdir, 'bundle.js')

switch (tool) {
  case 'esbuild': {
    const esbuild = await import('esbuild')
    await esbuild.build({
      entryPoints: [entry], bundle: true, platform: 'browser', format: 'iife',
      target: 'es2020', treeShaking: minify, minify, sourcemap: false,
      ...(minify ? { define: { 'process.env.NODE_ENV': '"production"' } } : {}),
      outfile: file, write: true
    })
    esbuild.stop()
    break
  }
  case 'rolldown': {
    const { rolldown } = await import('rolldown')
    const bundle = await rolldown({
      input: entry, platform: 'browser',
      transform: {
        target: 'es2020',
        ...(minify ? { define: { 'process.env.NODE_ENV': '"production"' } } : {})
      },
      treeshake: minify
    })
    try {
      await bundle.write({ file, format: 'iife', minify, sourcemap: false })
    } finally {
      await bundle.close()
    }
    break
  }
  case '@rspack/core': {
    const { rspack } = await import('@rspack/core')
    const config = {
      mode: minify ? 'production' : 'none',
      entry, target: ['web', 'es2020'], cache: false, devtool: false,
      output: { path: outdir, filename: 'bundle.js', iife: true },
      optimization: minify
        ? {
            minimize: true, usedExports: true, providedExports: true,
            sideEffects: true, innerGraph: true, concatenateModules: true,
            splitChunks: false, runtimeChunk: false
          }
        : {
            minimize: false, usedExports: false, providedExports: false,
            sideEffects: false, innerGraph: false, concatenateModules: false,
            splitChunks: false, runtimeChunk: false
          },
      module: {
        rules: [{
          test: /\.ts$/,
          loader: 'builtin:swc-loader',
          options: { jsc: { parser: { syntax: 'typescript' }, target: 'es2020' } }
        }]
      }
    }
    const stats = await new Promise((resolve, reject) => {
      rspack(config, (error, stats) => error ? reject(error) : resolve(stats))
    })
    if (stats.hasErrors()) throw new Error(stats.toString('errors-only'))
    break
  }
  default: throw new Error(`Unknown benchmark tool: ${tool}`)
}
