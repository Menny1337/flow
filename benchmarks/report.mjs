import assert from 'node:assert/strict'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function summarize(fixtures, tools, samples, trials) {
  const rows = []
  for (const { name } of fixtures) {
    const expectedTrials = typeof trials === 'number' ? trials : trials[name]
    for (const tool of tools) {
      const runs = samples.filter(s => s.tool === tool && s.fixture === name && s.round > 0)
      assert.equal(runs.length, expectedTrials)
      const ns = runs.map(s => s.elapsedNs).sort((a, b) => a - b)
      rows.push({
        fixture: name, tool, trials: expectedTrials, medianMs: median(ns) / 1e6,
        p95Ms: ns[Math.ceil(0.95 * expectedTrials) - 1] / 1e6,
        jsBytes: median(runs.map(s => s.jsBytes)), gzipBytes: median(runs.map(s => s.gzipBytes))
      })
    }
  }
  return rows
}

function table(rows) {
  return `| Graph | Tool | Median ms | p95 ms | JS bytes | Gzip bytes |
| --- | --- | ---: | ---: | ---: | ---: |
${rows.map(r => `| ${r.fixture} | ${r.tool} | ${r.medianMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.jsBytes} | ${r.gzipBytes} |`).join('\n')}`
}

export function markdown({
  started, machine: m, versions: v, trials, minifyTrials, scaleTrials, scaleMinifyTrials,
  summary, minifySummary
}) {
  const scaleMinifyNote = scaleMinifyTrials != null && scaleMinifyTrials !== minifyTrials
    ? ` (\`js-10000\`: ${scaleMinifyTrials} fresh processes after one warmup)`
    : ''
  const scaleDefaultNote = scaleTrials != null && scaleTrials !== trials
    ? ` (\`js-10000\`: ${scaleTrials} fresh processes after one warmup)`
    : ''
  const minifySection = minifySummary?.length
    ? `
## Production (--minify)

${table(minifySummary)}

Each production row covers ${minifyTrials} fresh processes after one warmup${scaleMinifyNote} on a warm
filesystem with minification, tree shaking and \`process.env.NODE_ENV="production"\` enabled.
`
    : ''
  return `# Vein browser bundle benchmark

Run started ${started} on ${m.os} (${m.kernel}, ${m.arch}).
${m.cpu}, ${m.logicalCPUs} logical CPUs, ${(m.memoryBytes / 2 ** 30).toFixed(1)} GiB RAM.
Node ${m.node}, zlib ${m.zlib}, ${v.blood}.
Vein ${v.vein} (SHA-256 \`${v.veinSHA256}\`),
@rspack/core ${v['@rspack/core']}, rolldown ${v.rolldown}, esbuild ${v.esbuild}.

${table(summary)}
${minifySection}
Each default row covers ${trials} fresh processes after one warmup${scaleDefaultNote} on a warm filesystem.
Times include startup, writing files and shutdown. Vein and esbuild-cli run
as standalone binaries. Vein also writes HTML. The other three rows per graph
include Node startup and API loading, including esbuild's service startup.
These results describe one-shot builds of synthetic ESM graphs. They do
not measure core compilation in isolation or incremental builds.

All bundles passed checksum and module count checks. Sizes are medians for
JavaScript alone, with gzip level 9. With fewer than 20 samples, p95 is
the maximum observed time, not a reliable tail estimate.
See [methodology](../../README.md#benchmarks) and
[all samples](metrics.json).
`
}
