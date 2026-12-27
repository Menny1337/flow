import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { gzipSync } from 'node:zlib'
import { generate } from './fixtures.mjs'
import { summarize, markdown } from './report.mjs'

const base = import.meta.dirname
const smoke = process.argv[2] === '--smoke'
const usage = 'Usage: node run.mjs [--smoke | --trials N]'
const count = process.argv[2] === '--trials' ? Number(process.argv[3]) : undefined
assert.equal(process.argv.length, smoke ? 3 : count === undefined ? 2 : 4, usage)
if (count !== undefined) assert(Number.isSafeInteger(count) && count > 0, usage)
const trials = smoke ? 0 : count ?? 20
const minifyTrials = smoke ? 0 : count ?? 10
const scaleTrials = smoke ? 0 : count ?? 5
const scaleMinifyTrials = smoke ? 0 : count ?? 3
const binary = join(base, '../build/vein')
const tools = ['@rspack/core', 'rolldown', 'esbuild']
const versions = {}
const pins = JSON.parse(readFileSync(join(base, 'package.json'))).devDependencies
for (const tool of tools) {
  const { version } = JSON.parse(readFileSync(join(base, 'node_modules', tool, 'package.json')))
  assert.equal(version, pins[tool], 'Run npm ci in benchmarks/')
  versions[tool] = version
}
// npm's bin/esbuild entry can be a JS wrapper. Invoke the pinned binary directly.
const esbuildCLI = join(base, 'node_modules', '@esbuild', `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild')
const nativeVersion = spawnSync(esbuildCLI, ['--version'], { encoding: 'utf8' })
if (nativeVersion.error) throw nativeVersion.error
assert.equal(nativeVersion.stdout.trim(), versions.esbuild)
tools.unshift('esbuild-cli')
if (!smoke) {
  const bytes = readFileSync(binary)
  assert(!bytes.includes('tools/transform.cjs'), 'Replace the v0.1 binary with the v0.7 release build')
  const veinVersion = spawnSync(binary, ['--version'], { env: { PATH: '' }, encoding: 'utf8' })
  if (veinVersion.error) throw veinVersion.error
  assert.equal(veinVersion.status, 0, veinVersion.stderr || veinVersion.stdout)
  assert.equal(veinVersion.stdout.trim(), 'vein 0.7.0', 'Expected v0.7 release build at ./build/vein')
  versions.vein = 'v0.7.0 release'
  versions.veinSHA256 = createHash('sha256').update(bytes).digest('hex')
  const blood = spawnSync(join(base, '../.tools/blood/bin/blood'), ['--version'], { encoding: 'utf8' })
  versions.blood = blood.status === 0 ? (blood.stdout || blood.stderr).trim() : 'unavailable'
  tools.unshift('vein')
}
const machine = {
  os: os.version(), kernel: os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model,
  logicalCPUs: os.cpus().length, memoryBytes: os.totalmem(), node: process.version,
  zlib: process.versions.zlib, npm: process.env.npm_config_user_agent?.split(' ')[0]
}
const env = { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' }
delete env.NODE_COMPILE_CACHE
delete env.NODE_OPTIONS
delete env.ESBUILD_BINARY_PATH

function command(tool, entry, out, mode) {
  const minify = mode === 'minify'
  if (tool === 'vein') {
    return minify
      ? [binary, 'build', entry, '--outdir', out, '--minify']
      : [binary, 'build', entry, '--outdir', out]
  }
  if (tool === 'esbuild-cli') {
    return [esbuildCLI, entry, '--bundle', '--platform=browser', '--format=iife',
      '--target=es2020', `--tree-shaking=${minify}`,
      ...(minify ? ['--minify', '--define:process.env.NODE_ENV="production"'] : []),
      '--log-level=warning', '--outfile=' + join(out, 'bundle.js')]
  }
  return [process.execPath, join(base, 'adapter.mjs'), tool, entry, out, mode]
}

function build(cwd, fixture, tool, mode = 'default') {
  const out = join(cwd, 'out')
  rmSync(out, { recursive: true, force: true })
  const [exe, ...args] = command(tool, './' + fixture.entry, out, mode)
  const baseEnv = mode === 'minify' ? { ...env, NODE_ENV: 'production' } : env
  const runEnv = tool === 'vein' ? { ...baseEnv, PATH: '' } : baseEnv
  const options = { cwd, env: runEnv, encoding: 'utf8', timeout: 120000 }
  const start = process.hrtime.bigint()
  const child = spawnSync(exe, args, options)
  const elapsedNs = Number(process.hrtime.bigint() - start)
  if (child.error) throw child.error
  assert.equal(child.status, 0, `${tool} (${mode}) ${fixture.name} ${child.signal || ''}\n${child.stdout}\n${child.stderr}`)

  const files = readdirSync(out, { recursive: true })
  assert(!files.some(f => f.endsWith('.map')), 'Unexpected sourcemap')
  const scripts = files.filter(f => /\.[cm]?js$/.test(f))
  assert.equal(scripts.length, 1, `${tool} (${mode}) expected one JS file, got ${scripts}`)
  const js = readFileSync(join(out, scripts[0]))
  const context = {}
  runInNewContext(js.toString('utf8'), context, { filename: `${tool}/${mode}/${fixture.name}`, timeout: 10000 })
  const { checksum, visits } = context
  assert.equal(checksum, fixture.checksum, `${tool} (${mode}) ${fixture.name} checksum`)
  assert.equal(visits, fixture.modules, `${tool} (${mode}) ${fixture.name} module executions`)
  return { elapsedNs, checksum, visits, jsBytes: js.length, gzipBytes: gzipSync(js, { level: 9 }).length }
}

function trialsFor(fixture, mode) {
  if (mode === 'minify') return fixture.modules >= 10000 ? scaleMinifyTrials : minifyTrials
  return fixture.modules >= 10000 ? scaleTrials : trials
}

function runSuite(fixtures, mode) {
  const suiteSamples = []
  for (const fixture of fixtures) {
    const count = trialsFor(fixture, mode)
    const cwd = join(work, fixture.name)
    for (let round = 0; round <= count; ++round) {
      for (let position = 0; position < tools.length; ++position) {
        const tool = tools[(round + position) % tools.length]
        const result = build(cwd, fixture, tool, mode)
        suiteSamples.push({ fixture: fixture.name, tool, round, position, ...result })
      }
    }
    console.log(`${fixture.name} (${mode}) verified ${fixture.modules} visits and checksum ${fixture.checksum} for ${tools.join(', ')}`)
  }
  return suiteSamples
}

const work = mkdtempSync(join(base, '.work-'))
try {
  const started = new Date().toISOString()
  const fixtures = [10, 100, 1000, 10000].map(n => generate(work, n, 'js'))
  fixtures.push(generate(work, 1000, 'ts'))
  const samples = runSuite(fixtures, 'default')
  const minifySamples = runSuite(fixtures, 'minify')
  if (smoke) {
    console.log('Competitor smoke (default + minify) passed. No Vein invocation or results written.')
  } else {
    const defaultTrialCounts = Object.fromEntries(fixtures.map(f => [f.name, trialsFor(f, 'default')]))
    const minifyTrialCounts = Object.fromEntries(fixtures.map(f => [f.name, trialsFor(f, 'minify')]))
    const summary = summarize(fixtures, tools, samples, defaultTrialCounts)
    const minifySummary = summarize(fixtures, tools, minifySamples, minifyTrialCounts)
    const data = {
      started, finished: new Date().toISOString(), machine, versions,
      trials, minifyTrials, scaleTrials, scaleMinifyTrials,
      fixtures, summary, minifySummary, samples, minifySamples
    }
    const report = markdown(data)
    const results = join(base, 'results')
    mkdirSync(results, { recursive: true })
    writeFileSync(join(results, 'metrics.json'), JSON.stringify(data, null, 2) + '\n')
    writeFileSync(join(results, 'report.md'), report)
    console.log(report)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
