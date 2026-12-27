import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { settings } from './index.mjs';
import { compiler, closeCompiler } from './compiler.mjs';

const host = '127.0.0.1';
export const devTools = ['vite', 'webpack', 'rspack'];

function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'UNSUPPORTED' });
}

export async function startDev({ root, prepared, tool }) {
  if (!devTools.includes(tool)) {
    unsupported(`${tool}: no integrated browser reload or HMR adapter in this lane`);
  }
  const entry = resolve(root, prepared.entry);
  if (relative(root, entry).startsWith('../')) unsupported('Dev entry is outside the disposable project root');
  const template = prepared.html ? readFileSync(resolve(root, prepared.html), 'utf8')
    : '<!doctype html><html><head></head><body><div id="root"></div></body></html>';
  const config = settings({ ...prepared, root, tool, entry, mode: 'development', outdir: join(root, 'dist') });
  let errors = '';
  const record = message => { errors = `${errors}${message}\n`.slice(-8192); };
  const start = tool === 'vite' ? startVite : startCompiler;
  const { server, close } = await start(config, template, record);
  return { url: `http://${host}:${server.address().port}/`, close, diagnostics: () => errors };
}

async function startVite({ root, entry, alias, define }, template, record) {
  const { createServer, createLogger } = await import('vite');
  const logger = createLogger('error');
  logger.error = record;
  const src = relative(root, entry).split('/').map(encodeURIComponent).join('/');
  const script = `<script type="module" src="/${src}"></script>`;
  const html = /<\/body>/i.test(template) ? template.replace(/<\/body>/i, `${script}</body>`) : template + script;
  const plugins = [{
    name: 'realbench-html',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const path = req.url.split('?')[0];
        if (path !== '/' && path !== '/index.html') return next();
        try {
          const page = await server.transformIndexHtml('/index.html', html);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(page);
        } catch (error) {
          next(error);
        }
      });
    },
  }];
  if (createRequire(entry).resolve.paths('react').some(dir => existsSync(join(dir, 'react/package.json')))) {
    const { default: react } = await import('@vitejs/plugin-react');
    plugins.push(react());
  }
  const cacheDir = mkdtempSync(join(root, '.realbench-vite-'));
  let vite;
  async function close() {
    try {
      await vite?.close();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }
  try {
    vite = await createServer({
      root, cacheDir, plugins, define, resolve: { alias }, customLogger: logger,
      configFile: false, envDir: false, publicDir: false, css: { postcss: { plugins: [] } },
      optimizeDeps: { entries: [entry] }, server: { host, port: 0, strictPort: true, open: false },
    });
    await vite.listen();
    return { server: vite.httpServer, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function startCompiler(config, template, record) {
  const rspack = config.tool === 'rspack';
  const Server = rspack ? (await import('@rspack/dev-server')).RspackDevServer
    : (await import('webpack-dev-server')).default;
  const Html = rspack ? (await import('@rspack/core')).HtmlRspackPlugin
    : (await import('html-webpack-plugin')).default;
  const instance = await compiler(config, true, [new Html({ templateContent: template })]);
  let dev;
  async function close() {
    try {
      await dev?.stop();
    } finally {
      await closeCompiler(instance);
    }
  }
  try {
    instance.hooks.failed.tap('RealBench', error => record(error.message));
    instance.hooks.done.tap('RealBench', stats => {
      if (stats.hasErrors()) record(stats.toString('errors-only'));
    });
    dev = new Server({
      host, port: 0, hot: true, open: false, static: false, setupExitSignals: false,
      devMiddleware: { publicPath: '/', stats: 'none' },
    }, instance);
    await dev.start();
    return { server: dev.server, close };
  } catch (error) {
    await close();
    throw error;
  }
}
