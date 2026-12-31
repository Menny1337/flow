import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inside } from '../build.mjs';

export function unsupported(message) {
  throw Object.assign(new Error(message), { code: 'UNSUPPORTED' });
}

// Translate the selected mode's prepared inputs, not flags from a second app manifest.
export function configure(config, options, dev = false) {
  const { root, entry, mode, prod, tool, alias, define } = config;
  const id = options.project?.id;
  if (options.project?.flowBuildOnly) unsupported(`${tool}: ${id} supports current Flow builds only`);
  const args = [...(options.flowArgs ?? []), ...(dev ? options.devArgs ?? [] : [])];
  const current = { id, conditions: [], css: [], workers: [], virtual: {} };
  config.current = current;
  const adaptations = [];
  const result = { comparable: true, adaptations };
  if (dev && options.publicDir) current.publicDir = inside(root, options.publicDir);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--jsx=solid') current.solid = true;
    else if (flag === '--loader:.js=jsx') current.jsAsJsx = true;
    else if (flag === '--spa') current.spa = true;
    else if (flag === '--isolate') current.isolate = true;
    else if (flag === '--condition') current.conditions.push(args[++i]);
    else if (flag === '--css') current.css.push(inside(root, args[++i]));
    else if (flag === '--worker' || flag === '--virtual') {
      const pair = args[++i];
      const index = pair.indexOf('=');
      if (index < 1) throw new Error(`Missing ${flag} mapping`);
      const name = pair.slice(0, index);
      const source = inside(root, pair.slice(index + 1));
      if (flag === '--virtual') current.virtual[name] = source;
      else {
        inside(root, name);
        if (!/^[\w./-]+\.js$/.test(name) || name.split('/').includes('..')) throw new Error(`Invalid worker name: ${name}`);
        current.workers.push({ name, entry: source });
      }
    } else unsupported(`${tool}: no equivalent for ${flag}`);
  }
  if (tool !== 'vite') {
    const env = { MODE: mode, DEV: !prod, PROD: prod, SSR: false, BASE_URL: '/' };
    for (const [key, value] of Object.entries(define)) {
      if (key.startsWith('import.meta.env.')) env[key.slice(16)] = JSON.parse(value);
    }
    define['import.meta.env'] = JSON.stringify(env);
    for (const [key, value] of Object.entries(env)) define[`import.meta.env.${key}`] = JSON.stringify(value);
  }
  if (current.jsAsJsx) adaptations.push('Parse JSX in the original .js entry.');
  if (current.solid) {
    current.conditions.push('solid');
    adaptations.push('Use the app-pinned Solid DOM compiler for JSX.');
  }
  if (current.conditions.length) adaptations.push(`Package conditions: ${current.conditions.join(', ')}.`);
  if (Object.keys(current.virtual).length) {
    Object.assign(alias, current.virtual);
    adaptations.push(`Use prepared providers: ${Object.keys(current.virtual).join(', ')}.`);
  }
  if (id === 'memos') {
    const file = createRequire(entry).resolve('maplibre-gl/dist/maplibre-gl-worker.mjs');
    current.workers.push({ name: 'maplibre-worker.js', entry: file });
  }
  if (id === 'actual') {
    for (const name of ['browser-server.js', 'shared-browser-server.ts']) {
      current.workers.push({ name: name.replace(/\.ts$/, '.js'), entry: join(root, 'packages/desktop-client/src', name) });
    }
    adaptations.push('Resolve Actual worker URLs and expand the desktop client locale glob.');
  }
  if (id === 'excalidraw' && tool === 'rspack') {
    result.comparable = false;
    result.reason = 'Rspack does not preserve the lazy module worker chunks as self-addressable ESM.';
  }
  if (current.css.length) adaptations.push(`Include ${current.css.length} ordered entry stylesheets before app imports.`);
  if (current.workers.length) {
    adaptations.push(`Bundle worker entries: ${current.workers.map(worker => worker.name).join(', ')}.`);
    if (dev) {
      result.comparable = false;
      result.reason = 'Workers are built at server startup, not watched for edits.';
    }
  }
  if (id === 'p5') adaptations.push('Handle byUrl and byContent assets alongside the prepared SVGR modules.');
  if (id === 'p5' && tool === 'rolldown') {
    adaptations.push('Use Dart Sass output directly for the editor stylesheet to retain the legacy tooltip media query.');
  }
  current.sass = ['takenote', 'p5', 'excalidraw', 'actual'].includes(id);
  if (current.sass) adaptations.push('Compile Sass imports with Dart Sass inside the build.');
  if (current.spa) adaptations.push('Enable SPA navigation fallback.');
  if (current.isolate) adaptations.push('Set COOP same-origin and COEP require-corp.');
  return result;
}

export function needsApi({ current }) {
  return current && (current.sass || current.solid || current.workers.length > 0 || current.css.length > 0 ||
    Object.keys(current.virtual).length > 0);
}
