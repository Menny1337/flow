import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function generate(root, modules, ext) {
  if (!Number.isInteger(modules) || modules < 1) {
    throw new RangeError(`Expected positive integer module count, got ${modules}`)
  }
  const name = `${ext}-${modules}`
  const dir = join(root, name)
  mkdirSync(dir)
  const type = ext === 'ts' ? ': number' : ''
  const filename = i => `m${i}.${ext}`
  const values = []
  let inputBytes = 0
  let edges = 0

  // Heap numbering keeps the graph shallow (depth ~13 at 10,000 modules).
  // Additional edges point into a small shared set of leaves. Modular mixing
  // stays well below Number.MAX_SAFE_INTEGER. Evaluate bottom-up,
  // independently of bundling.
  for (let i = modules - 1; i >= 0; --i) {
    const deps = new Set([2 * i + 1, 2 * i + 2, modules - 1 - (i % 4)]
      .filter(j => j > i && j < modules))
    edges += deps.size
    const lines = []
    let expected = 17 + i
    for (const j of deps) {
      lines.push(`import { value${j} } from "./${filename(j)}";`)
      expected += values[j]
    }
    for (let k = 0; k < 5; ++k) {
      expected = (31 * expected + i + k) % 1000000007
      if (expected % 2) expected += 7
    }
    values[i] = expected
    const terms = [17 + i, ...Array.from(deps, j => `value${j}`)].join(' + ')
    lines.push(
      'globalThis.visits = (globalThis.visits || 0) + 1;',
      `function mix(input${type})${type} {`,
      `  let n${type} = input;`,
      '  for (let k = 0; k < 5; k++) {',
      `    n = (n * 31 + ${i} + k) % 1000000007;`,
      '    if (n % 2 !== 0) n += 7;',
      '  }',
      '  return n;',
      '}',
      i === 0 ? `globalThis.checksum = mix(${terms});` : `export const value${i}${type} = mix(${terms});`,
      ''
    )
    const source = lines.join('\n')
    inputBytes += Buffer.byteLength(source)
    writeFileSync(join(dir, filename(i)), source)
  }
  return { name, entry: filename(0), modules, edges, inputBytes, checksum: values[0] }
}
