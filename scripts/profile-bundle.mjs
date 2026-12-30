import { existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const digits = new Map([...alphabet].map((char, index) => [char, index]));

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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node scripts/profile-bundle.mjs [--sources] bundle.js [bundle.js ...]');
  } else {
    const sources = args.includes('--sources');
    const files = args.filter(arg => arg !== '--sources');
    if (!files.length || files.some(file => file.startsWith('--'))) {
      console.error('Usage: node scripts/profile-bundle.mjs [--sources] bundle.js [bundle.js ...]');
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(files.map(file => profileBundle(file, { sources })), null, 2));
    }
  }
}
