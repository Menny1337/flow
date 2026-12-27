import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import manifest from './package.json' with { type: 'json' };

const pins = manifest.devDependencies;
export const versions = {
  vein05: '0.5.0', vein06: '0.6.0', esbuild: pins.esbuild, rolldown: pins.rolldown,
  rspack: pins['@rspack/core'], vite: pins.vite, webpack: pins.webpack, bun: pins.bun,
};

const modules = join(import.meta.dirname, 'node_modules');
const { platform, arch } = process;
const exe = platform === 'win32' ? '.exe' : '';
const extensions = ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'webm', 'wav'];
export const assets = Object.fromEntries(extensions.map(ext => [`.${ext}`, 'file']));

export function veinEnv(tool) {
  const sass = process.env.VEIN_SASS;
  if (tool !== 'vein' || sass == null) return { PATH: '' };
  if (!isAbsolute(sass) || !statSync(sass).isFile()) throw new Error('VEIN_SASS must be an absolute executable path');
  accessSync(sass, constants.X_OK);
  // The standalone Dart Sass launcher calls readlink and dirname.
  const PATH = platform === 'darwin' || platform === 'linux' ? '/bin:/usr/bin' : '';
  return { PATH, VEIN_SASS: sass };
}

export function settings({ tool, root, entry, outdir, mode, defines = {}, aliases = {} }) {
  if (tool !== 'vein' && !Object.hasOwn(versions, tool)) throw new Error(`Unknown benchmark tool: ${tool}`);
  if (!['development', 'production'].includes(mode)) throw new Error(`Unknown mode: ${mode}`);
  return {
    tool, root, entry, outdir, mode, prod: mode === 'production',
    define: { ...defines, 'process.env.NODE_ENV': JSON.stringify(mode) },
    alias: Object.fromEntries(Object.entries(aliases).map(([key, path]) => [key, resolve(root, path)])),
  };
}

export function esbuildOptions({ root, entry, outdir, prod, define, alias, mode, current }) {
  return {
    absWorkingDir: root, entryPoints: [entry], outdir, entryNames: 'bundle', splitting: true,
    bundle: true, platform: 'browser', format: 'esm', jsx: 'automatic', conditions: [mode, ...(current?.conditions ?? [])],
    minify: prod, define, alias, loader: { '.js': 'jsx', ...assets }, logLevel: 'warning',
  };
}

function flags(name, values, separator) {
  return Object.entries(values).map(([key, value]) => `--${name}${key}${separator}${value}`);
}

export async function command(options) {
  const config = settings(options);
  const { tool, root, entry, outdir, mode, prod, define, alias } = config;
  const env = { NODE_ENV: mode, NODE_DISABLE_COMPILE_CACHE: '1' };
  const adaptations = [];
  const result = { cwd: root, env, adaptations };
  if (options.current && tool === 'vein') {
    result.comparable = true;
    result.execution = 'native';
  }
  if (tool === 'vein' || tool === 'vein05' || tool === 'vein06') {
    if (!options[tool]) throw new Error(`Missing ${tool} binary`);
    const extra = tool === 'vein' ? [
      ...Object.entries(alias).flatMap(([key, path]) => ['--alias', `${key}=${path}`]),
      ...(options.veinArgs ?? []),
    ] : [];
    if (extra.length) adaptations.push(`Current Vein flags: ${extra.join(' ')}`);
    if (tool !== 'vein' && Object.keys(alias).length) adaptations.push('Vein has no alias flag. Resolution requires app tsconfig paths.');
    Object.assign(env, veinEnv(tool));
    if (env.VEIN_SASS) adaptations.push(`VEIN_SASS=${env.VEIN_SASS}`);
    return {
      ...result, cmd: options[tool], html: 'index.html',
      args: ['build', entry, '--outdir', outdir, ...(prod ? ['--minify'] : []),
        ...(options.html ? ['--html', options.html] : []),
        ...Object.entries(define).flatMap(([key, value]) => ['--define', `${key}=${value}`]), ...extra],
    };
  }
  let api = false;
  if (options.current) {
    const { configure, needsApi } = await import('./current.mjs');
    Object.assign(result, configure(config, options));
    api = needsApi(config);
    result.execution = !api && ['esbuild', 'bun'].includes(tool) ? 'native' : 'api';
  }
  if (tool === 'esbuild' && !api) {
    const { entryNames, loader, conditions } = esbuildOptions(config);
    return {
      ...result, cmd: join(modules, '@esbuild', `${platform}-${arch}`, exe ? 'esbuild.exe' : 'bin/esbuild'),
      args: [entry, '--bundle', '--platform=browser', '--format=esm', '--jsx=automatic',
        `--conditions=${conditions.join(',')}`, `--outdir=${outdir}`, `--entry-names=${entryNames}`, '--splitting',
        '--log-level=warning', ...(prod ? ['--minify'] : []),
        ...flags('define:', define, '='), ...flags('alias:', alias, '='), ...flags('loader:', loader, '=')],
    };
  }
  const driver = [join(import.meta.dirname, 'build.mjs'), JSON.stringify(config)];
  if (tool === 'bun') {
    result.adaptations.push('Bun can inline small assets referenced by CSS.');
    const os = platform === 'win32' ? 'windows' : platform;
    const cpu = arch === 'arm64' ? 'aarch64' : arch;
    const cmd = join(modules, '@oven', `bun-${os}-${cpu}`, 'bin', `bun${exe}`);
    if (api) return { ...result, cmd, args: ['--no-install', '--no-env-file', ...driver] };
    const paths = Object.fromEntries(Object.entries(alias).flatMap(([key, path]) =>
      [[key, [path]], [`${key}/*`, [`${path}/*`]]]));
    const tsconfig = [];
    if (Object.keys(paths).length) {
      result.adaptations.push('Bun uses a CLI tsconfig with the requested aliases instead of the app tsconfig.');
      tsconfig.push(`--tsconfig-raw=${JSON.stringify({ compilerOptions: { paths } })}`);
    }
    return {
      ...result, cmd,
      args: ['build', entry, '--no-install', '--no-env-file', '--target=browser', '--format=esm',
        '--jsx-runtime=automatic', `--${mode}`, `--outdir=${outdir}`, '--entry-naming=bundle.[ext]', '--splitting',
        ...(config.current?.conditions ?? []).map(name => `--conditions=${name}`),
        ...tsconfig, ...flags('define=', define, ':'), ...flags('loader=', assets, ':')],
    };
  }
  if (tool === 'rolldown') result.adaptations.push('Rolldown uses a Lightning CSS plugin to extract styles and emit assets.');
  if (tool === 'webpack' || tool === 'rspack') result.adaptations.push('Allow extensionless ESM paths and default CSS Modules imports.');
  if (tool === 'webpack') result.adaptations.push('Webpack uses swc-loader for TS and JSX, and native CSS output without CSS minification.');
  if (tool === 'vite') result.adaptations.push('Vite uses its build API with the JS entry, not the app config or public directory.');
  return { ...result, cmd: process.execPath, args: driver };
}

export async function warm(options) {
  if (options.compare) return null;
  const config = settings(options);
  if (config.tool === 'esbuild') {
    const { context } = await import('esbuild');
    const ctx = await context(esbuildOptions(config));
    return { rebuild: () => ctx.rebuild(), close: () => ctx.dispose() };
  }
  if (config.tool === 'webpack' || config.tool === 'rspack') {
    const { session } = await import('./compiler.mjs');
    return session(config, true);
  }
  return null;
}
