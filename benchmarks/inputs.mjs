import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import project from '../package.json' with { type: 'json' }
import manifest from './package.json' with { type: 'json' }

const modules = join(import.meta.dirname, 'node_modules')
// npm's bin/esbuild can be a JS wrapper. Time the native binary.
export const esbuildCLI = join(modules, '@esbuild', `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild')

export function toolVersions(tools) {
  return Object.fromEntries(tools.map(tool => {
    const { version } = JSON.parse(readFileSync(join(modules, tool, 'package.json')))
    assert.equal(version, manifest.devDependencies[tool], 'Run npm ci in benchmarks/')
    if (tool === 'esbuild') assert.equal(binaryVersion(esbuildCLI), version)
    return [tool, version]
  }))
}

function binaryVersion(binary) {
  const result = spawnSync(binary, ['--version'], { env: { PATH: '' }, encoding: 'utf8' })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim()
}

export function flowRelease(binary) {
  const bytes = readFileSync(binary)
  assert(!bytes.includes('tools/transform.cjs'), 'Replace the v0.1 binary with the current release build')
  assert.equal(binaryVersion(binary), `${project.name} ${project.version}`, `Expected the current release at ${binary}`)
  return { version: project.version, sha256: createHash('sha256').update(bytes).digest('hex') }
}
