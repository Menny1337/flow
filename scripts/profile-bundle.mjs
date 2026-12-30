import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const digits = new Map([...alphabet].map((char, index) => [char, index]));
const usage = `Usage: node scripts/profile-bundle.mjs [--sources] bundle.js [bundle.js ...]
       node scripts/profile-bundle.mjs --compare [--sources] [--limit N] [--fail-on-increase] BASE CURRENT`;

function vlq(segment) {
  const values = [];
  let index = 0;
  while (index < segment.length) {
    let value = 0;
    let shift = 0;
    let digit;
    do {
      digit = digits.get(segment[index++]);
      if (digit === undefined || shift > 50) throw new Error(`Invalid source-map VLQ: ${segment}`);
      value += (digit & 31) * 2 ** shift;
      shift += 5;
    } while (digit & 32);
    const magnitude = Math.floor(value / 2);
    values.push(value % 2 ? -magnitude : magnitude);
  }
  return values;
}

function mappings(map) {
  if (map.version !== 3 || !Array.isArray(map.sources) || typeof map.mappings !== 'string') {
    throw new Error('Expected a Source Map v3 with sources and mappings');
  }
  const lines = [];
  let source = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let name = 0;
  for (const [line, encoded] of map.mappings.split(';').entries()) {
    let column = 0;
    const entries = [];
    for (const segment of encoded ? encoded.split(',') : []) {
      const fields = vlq(segment);
      if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
        throw new Error(`Invalid source-map segment: ${segment}`);
      }
      column += fields[0];
      if (column < 0) throw new Error(`Negative generated column: ${column}`);
      if (fields.length === 1) {
        entries.push({ column, source: null });
        continue;
      }
      source += fields[1];
      originalLine += fields[2];
      originalColumn += fields[3];
      if (fields.length === 5) name += fields[4];
      if (source < 0 || source >= map.sources.length || originalLine < 0 || originalColumn < 0) {
        throw new Error(`Invalid source-map position: ${segment}`);
      }
      if (fields.length === 5 && (!Array.isArray(map.names) || name < 0 || name >= map.names.length)) {
        throw new Error(`Invalid source-map name: ${segment}`);
      }
      entries.push({ column, source });
    }
    lines[line] = entries;
  }
  return lines;
}

function sourceLabel(source, root, sources, cwd) {
  if (root && !isAbsolute(source) && !source.startsWith('virtual:') && !source.includes('://')) {
    source = `${root.replace(/\/$/, '')}/${source}`;
  }
  if (source.startsWith('file://')) source = fileURLToPath(source);
  const path = source.replaceAll('\\', '/');
  const parts = path.split('/');
  const index = parts.lastIndexOf('node_modules');
  if (index >= 0 && index + 1 < parts.length) {
    let name = parts[index + 1];
    let after = index + 2;
    if (name.startsWith('@') && after < parts.length) name += `/${parts[after++]}`;
    if (name !== '.pnpm') return sources ? [name, ...parts.slice(after)].join('/') : name;
  }
  if (path.startsWith('virtual:')) return 'virtual';
  if (path.includes('://')) return 'remote';
  if (sources) return isAbsolute(source) ? relative(cwd, source) : path;
  return 'local';
}

export function profileBundle(file, { sources = false, cwd = process.cwd() } = {}) {
  const buffer = readFileSync(file);
  const raw = buffer.length;
  const mapFile = `${file}.map`;
  const report = {
    file: basename(file),
    raw,
    gzip: gzipSync(buffer, { level: 9 }).length,
    map: existsSync(mapFile),
    mapped: 0,
    unmapped: raw,
    groups: [],
  };
  if (!report.map) return report;
  const map = JSON.parse(readFileSync(mapFile, 'utf8'));
  const positions = mappings(map);
  const generated = buffer.toString('utf8').split(/\r\n|[\r\n\u2028\u2029]/);
  const groups = new Map();
  for (const [line, entries] of positions.entries()) {
    if (line >= generated.length) continue;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.source === null) continue;
      const end = entries[index + 1]?.column ?? generated[line].length;
      if (end < entry.column || end > generated[line].length) {
        throw new Error(`Generated source-map column outside line ${line + 1}: ${end}`);
      }
      const length = Buffer.byteLength(generated[line].slice(entry.column, end));
      if (!length) continue;
      const label = sourceLabel(map.sources[entry.source], map.sourceRoot, sources, cwd);
      groups.set(label, (groups.get(label) ?? 0) + length);
      report.mapped += length;
    }
  }
  report.unmapped = raw - report.mapped;
  report.groups = [...groups].map(([name, bytes]) => ({ name, bytes }));
  report.groups.sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return report;
}

function bundlePaths(path) {
  const stat = statSync(path);
  if (stat.isFile()) return { directory: false, files: [path] };
  if (!stat.isDirectory()) throw new Error(`Not a bundle file or directory: ${path}`);
  const files = readdirSync(path, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => join(path, entry.name))
    .sort();
  if (!files.length) throw new Error(`No .js bundles in directory: ${path}`);
  return { directory: true, files };
}

function sizes(profile) {
  return {
    raw: profile.raw,
    gzip: profile.gzip,
    mapped: profile.map ? profile.mapped : null,
    unmapped: profile.map ? profile.unmapped : null,
  };
}

function sizeDelta(baseline, current) {
  return {
    raw: current.raw - baseline.raw,
    gzip: current.gzip - baseline.gzip,
    mapped: baseline.mapped === null || current.mapped === null ? null : current.mapped - baseline.mapped,
    unmapped: baseline.unmapped === null || current.unmapped === null ? null : current.unmapped - baseline.unmapped,
  };
}

function addSizes(total, size) {
  total.raw += size.raw;
  total.gzip += size.gzip;
  if (size.mapped === null) {
    total.mapped = null;
    total.unmapped = null;
  } else if (total.mapped !== null) {
    total.mapped += size.mapped;
    total.unmapped += size.unmapped;
  }
}

function compareFile(baseline, current, limit) {
  const before = sizes(baseline);
  const after = sizes(current);
  const attribution = baseline.map && current.map ? 'available' :
    !baseline.map && !current.map ? 'missing-both-maps' :
    !baseline.map ? 'missing-baseline-map' : 'missing-current-map';
  const groups = new Map();
  if (attribution === 'available') {
    for (const group of baseline.groups) groups.set(group.name, { name: group.name, baseline: group.bytes, current: 0 });
    for (const group of current.groups) {
      if (!groups.has(group.name)) groups.set(group.name, { name: group.name, baseline: 0, current: 0 });
      groups.get(group.name).current = group.bytes;
    }
  }
  const changes = [...groups.values()].map(group => ({ ...group, delta: group.current - group.baseline }))
    .filter(group => group.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    file: current.file,
    baseline,
    current,
    delta: sizeDelta(before, after),
    attribution,
    groupCount: changes.length,
    groups: limit ? changes.slice(0, limit) : changes,
  };
}

export function compareBundles(baselinePath, currentPath, { sources = false, cwd = process.cwd(), limit = 10 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('--limit must be a non-negative integer');
  const baseline = bundlePaths(baselinePath);
  const current = bundlePaths(currentPath);
  if (baseline.directory !== current.directory) throw new Error('Compare two bundle files or two directories');
  let pairs = [[baseline.files[0], current.files[0]]];
  if (baseline.directory) {
    const before = new Map(baseline.files.map(file => [basename(file), file]));
    const after = new Map(current.files.map(file => [basename(file), file]));
    const missing = [...before.keys()].filter(name => !after.has(name));
    const extra = [...after.keys()].filter(name => !before.has(name));
    if (missing.length || extra.length) {
      const details = [];
      if (missing.length) details.push(`missing from current: ${missing.join(', ')}`);
      if (extra.length) details.push(`missing from baseline: ${extra.join(', ')}`);
      throw new Error(`Bundle filenames differ (${details.join('; ')})`);
    }
    pairs = [...before].map(([name, file]) => [file, after.get(name)]);
  }
  const files = pairs.map(([before, after]) => compareFile(
    profileBundle(before, { sources, cwd }), profileBundle(after, { sources, cwd }), limit,
  ));
  const totals = {
    baseline: { raw: 0, gzip: 0, mapped: 0, unmapped: 0 },
    current: { raw: 0, gzip: 0, mapped: 0, unmapped: 0 },
    delta: {},
  };
  for (const file of files) {
    addSizes(totals.baseline, sizes(file.baseline));
    addSizes(totals.current, sizes(file.current));
  }
  totals.delta = sizeDelta(totals.baseline, totals.current);
  return {
    files,
    totals,
    increased: files.filter(file => file.delta.raw > 0 || file.delta.gzip > 0).map(file => file.file),
  };
}

function cli(args) {
  if (args.includes('--help')) {
    console.log(usage);
    return;
  }
  const files = [];
  let sources = false;
  let compare = false;
  let fail = false;
  let limit = 10;
  let limited = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--sources') sources = true;
    else if (arg === '--compare') compare = true;
    else if (arg === '--fail-on-increase') fail = true;
    else if (arg === '--limit') {
      const value = args[++index];
      if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error('--limit must be a non-negative integer');
      }
      limit = Number(value);
      limited = true;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else files.push(arg);
  }
  if (compare) {
    if (files.length !== 2) throw new Error('--compare requires exactly two bundle files or directories');
    const report = compareBundles(files[0], files[1], { sources, limit });
    console.log(JSON.stringify(report, null, 2));
    if (fail && report.increased.length) {
      console.error(`Bundle size increased for: ${report.increased.join(', ')}`);
      process.exitCode = 1;
    }
  } else {
    if (fail || limited) throw new Error('--limit and --fail-on-increase require --compare');
    if (!files.length) throw new Error(usage);
    console.log(JSON.stringify(files.map(file => profileBundle(file, { sources })), null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
