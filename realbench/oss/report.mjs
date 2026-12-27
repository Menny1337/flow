import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(rows, config) {
  const groups = new Map();
  for (const row of rows) {
    const trials = row.samples.filter(sample => sample.round > config.warmups);
    const passed = !row.failure && ['native', 'adapted'].includes(row.status) &&
      row.outputs.length > 0 && row.outputs.every(output =>
        (output.supplement ?? output).verification?.failure === null);
    row.deterministic = row.outputs.length > 1 ? false
      : row.samples.filter(sample => sample.sha256).length > 1 ? true : null;
    row.rank = null;
    row.summary = null;
    if (!passed || !config.trials || trials.length !== config.trials) continue;
    const times = trials.map(sample => sample.ms).sort((a, b) => a - b);
    const cpu = trials.map(sample => sample.cpuMs).sort((a, b) => a - b);
    const rss = trials.map(sample => sample.peakRssBytes);
    row.summary = {
      firstMs: row.samples[0].ms, trials: times.length, lowSampleCount: times.length < 20,
      medianMs: median(times), p95Ms: times[Math.ceil(times.length * .95) - 1],
      medianCpuMs: cpu.every(Number.isFinite) ? median(cpu) : null,
      peakRssBytes: rss.every(Number.isFinite) ? Math.max(...rss) : null,
    };
    if (row.lane === 'original' || row.pageOnly || !row.deterministic || row.comparable === false ||
        (config.compare && row.comparable !== true)) continue;
    const key = `${row.id}:${row.mode}:${row.lane}:${row.pass}:${row.status}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.summary.medianMs - b.summary.medianMs);
    for (const [i, row] of group.entries()) row.rank = i + 1;
  }
}

const cell = value => String(value).replaceAll('|', '\\|').replaceAll('<', '&lt;').replace(/\s+/g, ' ');
const ms = value => value == null ? '-' : value.toFixed(2);
const size = type => type ? `${type.raw}/${type.gzip}/${type.brotli}` : '-';

function status(row) {
  if (row.pageOnly) return `${row.status} (page only)`;
  if (row.comparable === false && ['native', 'adapted'].includes(row.status)) return `${row.status} (unequal)`;
  return row.status;
}

export function markdown({ config, started, machine, projects, rows, binaries }) {
  const lines = [
    `# RealBench: ${config.compare ? 'current comparison, ' : ''}${config.kind}`, '',
    `${started}. ${machine.os} ${machine.kernel} ${machine.arch}, ${machine.cpu}.`,
    `Node ${machine.node}. Chrome ${machine.chrome ?? 'not measured'}. Seed ${config.seed}.`, '',
    '| Project | Revision | Preparation |', '| --- | --- | --- |',
  ];
  for (const info of projects) {
    lines.push(`| ${info.id} | ${info.project?.ref ?? '-'} | ${cell(info.failure ?? 'ready')} |`);
  }
  if (config.kind === 'prepare') return lines.join('\n') + '\n';
  if (binaries?.vein?.sha256) {
    lines.push('', `Current binary: ${cell(binaries.vein.version)}, SHA-256 \`${binaries.vein.sha256}\`. No pinned revision.`);
  }
  if (config.trials) {
    timing(lines, config, rows);
  } else {
    lines.push('', 'One correctness pass per case.', '',
      '| App | Mode | Lane | Tool | Status | Failure stage |', '| --- | --- | --- | --- | --- | --- |');
    for (const row of rows) {
      lines.push(`| ${row.id} (${row.pass}) | ${row.mode} | ${row.lane} | ${row.tool} | ${status(row)} | ${row.failure?.stage ?? '-'} |`);
    }
  }
  lines.push('', '## Exceptions and adaptations', '');
  for (const row of rows) {
    const notes = [...row.adaptations];
    if (row.reason) notes.push(row.reason);
    if (row.failure) notes.push(`${row.failure.stage}: ${row.failure.message.slice(0, 500)}`);
    if (row.pageOnly) notes.push('Unassisted verification failed. See JSON for both checks.');
    if (notes.length) lines.push(`- ${row.id} (${row.pass}) ${row.mode} ${row.lane} ${row.tool}: ${cell(notes.join('; '))}`);
  }
  return lines.join('\n') + '\n';
}

function timing(lines, config, rows) {
  lines.push('', `First invocation, ${config.warmups} warmups, ${config.trials} trials. ` +
    (config.trials < 20 ? '**Low sample count.** ' : '') + 'Times in ms. Peak RSS in bytes.',
  'A dash means not measured or not ranked. Compare median ranks only within one app, pass, mode, lane and status.',
  'Original builds, unequal work, page-only checks, failures and different hashes have no rank.', '',
  '| App | Mode | Lane | Tool | Status | Repeatable | Rank | First | Median | p95 | Median CPU | Peak RSS |',
  '| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    const s = row.summary;
    const lane = row.execution ? `${row.lane} (${row.execution})` : row.lane;
    lines.push(`| ${row.id} (${row.pass}) | ${row.mode} | ${lane} | ${row.tool} | ${status(row)} | ${row.deterministic ?? '-'} | ` +
      `${row.rank ?? '-'} | ${ms(s?.firstMs)} | ${ms(s?.medianMs)} | ${ms(s?.p95Ms)} | ` +
      `${ms(s?.medianCpuMs)} | ${s?.peakRssBytes ?? '-'} |`);
  }
  lines.push('', '## Output bytes', '',
    'One row per distinct output. JS and CSS show raw/gzip/Brotli. Initial and lazy show observed JS + CSS raw bytes.',
    'Disk includes all emitted files. Supplemental files are separate.', '',
    '| App | Mode | Lane | Tool | SHA-256 prefix | JS | CSS | Initial | Lazy | Disk | Supplemental |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    for (const { bytes, sha256, supplement } of row.outputs) {
      if (!bytes) continue;
      lines.push(`| ${row.id} (${row.pass}) | ${row.mode} | ${row.lane} | ${row.tool} | ${sha256.slice(0, 12)} | ` +
        `${size(bytes.total.js)} | ${size(bytes.total.css)} | ${bytes.initial.js.raw + bytes.initial.css.raw} | ` +
        `${bytes.lazy.js.raw + bytes.lazy.css.raw} | ${bytes.diskBytes} | ${supplement?.bytes.diskBytes ?? '-'} |`);
    }
  }
}

export function save(report) {
  const { output } = report.config;
  summarize(report.rows, report.config);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  writeFileSync(output.slice(0, -5) + '.md', markdown(report));
}
