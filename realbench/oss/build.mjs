import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

export function inside(root, name, allowRoot = false) {
  if (typeof name !== 'string' || !name || isAbsolute(name)) throw new Error(`Expected a relative path: ${name}`);
  const path = resolve(root, name);
  const rel = relative(root, path);
  if ((!allowRoot && !rel) || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path outside allowed directory: ${name}`);
  }
  return path;
}

export function checkOutputPath(root, dir) {
  let path = root;
  for (const part of relative(root, dir).split(sep)) {
    path = inside(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Not a plain output directory: ${path}`);
  }
}

function readTree(dir) {
  const files = new Map();
  const hash = createHash('sha256');
  function collect(path) {
    for (const name of readdirSync(path).sort()) {
      const file = join(path, name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) {
        collect(file);
      } else if (stat.isFile()) {
        const key = relative(dir, file).split(sep).join('/');
        const bytes = readFileSync(file);
        files.set(key, bytes);
        hash.update(JSON.stringify([key, bytes.length])).update(bytes);
      } else {
        throw new Error(`Not a plain output file: ${file}`);
      }
    }
  }
  if (!lstatSync(dir).isDirectory()) throw new Error(`Not an output directory: ${dir}`);
  collect(dir);
  return { files, sha256: hash.digest('hex') };
}

export function snapshot(dir, requestedHtml) {
  const { files, sha256 } = readTree(dir);
  const html = relative(dir, inside(dir, requestedHtml ?? 'index.html')).split(sep).join('/');
  const generated = !requestedHtml && !files.has(html) && files.has('bundle.js');
  if (!generated && !files.has(html)) throw new Error(`Build did not emit ${html}`);
  return { files, sha256, html, generated };
}

export function copyPublic(root, publicDir, outdir) {
  const dir = inside(root, publicDir);
  checkOutputPath(root, dir);
  cpSync(dir, outdir, { recursive: true, force: false, filter(path, target) {
    const stat = lstatSync(path);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Not a plain public asset: ${path}`);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing && !(existing.isDirectory() && stat.isDirectory())) {
      throw new Error(`Public asset conflicts with build output: ${target}`);
    }
    return true;
  } });
}

export function supplemental(root, staticDir, emitted) {
  const dir = inside(root, staticDir);
  checkOutputPath(root, dir);
  const { files } = readTree(dir);
  for (const name of files.keys()) {
    if (emitted.has(name) || !/\.(?:[cm]?js|css|woff2?|ttf|otf)$/i.test(name)) files.delete(name);
  }
  return files;
}

export function sizes(files, initial, lazy) {
  const metrics = {};
  let diskBytes = 0;
  for (const phase of ['total', 'initial', 'lazy', 'unobserved']) {
    metrics[phase] = {};
    for (const kind of ['js', 'css']) metrics[phase][kind] = { files: 0, raw: 0, gzip: 0, brotli: 0 };
  }
  for (const [name, bytes] of files) {
    diskBytes += bytes.length;
    const kind = /\.[cm]?js$/i.test(name) ? 'js' : /\.css$/i.test(name) ? 'css' : null;
    if (!kind) continue;
    const phase = initial.has(name) ? 'initial' : lazy.has(name) ? 'lazy' : 'unobserved';
    const gzip = gzipSync(bytes, { level: 9 }).length;
    const brotli = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).length;
    for (const group of [metrics.total[kind], metrics[phase][kind]]) {
      group.files++;
      group.raw += bytes.length;
      group.gzip += gzip;
      group.brotli += brotli;
    }
  }
  return { diskBytes, ...metrics };
}

const time = '/usr/bin/time';
export const meter = !existsSync(time) ? null : process.platform === 'darwin' ? 'bsd'
  : process.platform === 'linux' && /GNU Time/i.test(spawnSync(time, ['--version'], { encoding: 'utf8' }).stdout)
    ? 'gnu' : null;

export function resources(stderr, format) {
  const match = format === 'bsd'
    ? stderr.match(/real\s+[\d.]+\s+user\s+([\d.]+)\s+sys\s+([\d.]+)\s+(\d+)\s+maximum resident set size/)
    : format === 'gnu' && stderr.match(/^REALBENCH (\S+) (\S+) (\d+)$/m);
  if (!match) return { cpuMs: null, peakRssBytes: null };
  return { cpuMs: Math.round((Number(match[1]) + Number(match[2])) * 1000),
    peakRssBytes: Number(match[3]) * (format === 'gnu' ? 1024 : 1) };
}

export async function measure({ cmd, args, cwd, env }, mode, timed) {
  const base = { NODE_DISABLE_COMPILE_CACHE: '1', NODE_ENV: mode, LC_ALL: 'C' };
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'USERPROFILE']) {
    if (process.env[name]) base[name] = process.env[name];
  }
  const format = timed && meter;
  const argv = format === 'bsd' ? ['-lp', cmd, ...args]
    : format === 'gnu' ? ['-f', '\nREALBENCH %U %S %M', cmd, ...args] : args;
  const group = process.platform !== 'win32';
  const options = { cwd, env: { ...base, ...env }, detached: group, stdio: ['ignore', 'pipe', 'pipe'] };
  const start = timed && process.hrtime.bigint();
  const child = spawn(format ? time : cmd, argv, options);
  let stdout = '', stderr = '', timedOut = false;
  child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-8192); });
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
  const timer = setTimeout(() => {
    timedOut = true;
    if (group) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  }, 300_000);
  try {
    const [status, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve([code, signal]));
    });
    const ms = timed && Number(process.hrtime.bigint() - start) / 1e6;
    const failure = timedOut ? 'Build exceeded 300 seconds' : status === 0 ? null
      : `Build exited with ${signal ?? status}\n${stdout}\n${stderr}`.trim();
    return { ...(timed && { ms, ...resources(stderr, format) }), status, signal, failure };
  } finally {
    clearTimeout(timer);
  }
}
