import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { json, publicKey } from '../src/index.js'
import { generatePython, generateTypeScript, parseManifest } from '../src/manifest/index.js'

const manifest = (key: string) => {
  const result = parseManifest(`version: 1\nenvironments: { prod: {} }\nkeys:\n  A: ${key}\n`)
  if (!result.ok) throw new Error(JSON.stringify(result.errors))
  return result.manifest
}

describe('the TypeScript module', () => {
  it('writes a json default that is a string as JSON text, as publicKey() reads it', () => {
    const text = generateTypeScript(manifest(`{ kind: public, type: json, default: '"dark"' }`))
    expect(text).toContain(`A: publicKey(json, '"dark"'),`)
    expect(publicKey(json, '"dark"').default).toBe('dark')
  })

  it('writes a json default that is not a string as a literal', () => {
    const text = generateTypeScript(
      manifest(`{ kind: public, type: json, default: '{"a":[1,null,"x"],"b-c":{}}' }`),
    )
    expect(text).toContain(`A: publicKey(json, { a: [1, null, 'x'], 'b-c': {} }),`)
  })
})

describe('the Python module', () => {
  const docstring = (description: string) => {
    const text = generatePython(
      manifest(`{ kind: server, optional: true, description: ${JSON.stringify(description)} }`),
    )
    return text.split('\n').find(line => line.startsWith('    """'))!
  }

  it.each([
    ['The URL.', '    """The URL."""'],
    ['Say "hi"', '    """Say "hi\\""""'],
    ['A path: C:\\new\\', '    """A path: C:\\\\new\\\\"""'],
    ['a\\"', '    """a\\\\\\""""'],
    ['"""', '    """\\"\\"\\""""'],
  ])('writes the description %j as a docstring', (description, line) => {
    expect(docstring(description)).toBe(line)
    const python = spawnSync('python3', [
      '-c',
      'import sys; print(eval(sys.argv[1]), end="")',
      line.trim(),
    ])
    // Python itself reads the text back, on a computer that has it.
    if (!python.error) expect(python.stdout.toString()).toBe(description)
  })
})
