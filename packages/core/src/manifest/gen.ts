// `till gen`: the typed modules of SPEC section 9. The output for a manifest is fixed, byte for
// byte (spec/vectors/codegen/expected/).
import type { Json } from '../types.js'
import { typeFor } from '../types.js'
import type { KeyModel, ManifestModel } from './index.js'

const HEADER = 'Do not edit. Source: till.yml. Written by `till gen`.'
const WIDTH = 100

const words = (text: string) => text.split(/[^a-zA-Z0-9]+/).filter(Boolean)
const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()

/** `CHECKOUT_MODE` to `CheckoutMode`. */
export function pascalCase(text: string): string {
  const name = words(text).map(capital).join('')
  return /^[0-9]/.test(name) ? `V${name}` : name || 'Value'
}

/** The typed default of a key, or `undefined`. */
function typedDefault(key: KeyModel): Json | undefined {
  if (key.default === undefined) return undefined
  return typeFor(key.type, key.values).coerce(key.default) as Json
}

// TypeScript.

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function tsString(text: string): string {
  return `'${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`
}

function tsLiteral(value: Json): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return tsString(value)
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return `[${value.map(tsLiteral).join(', ')}]`
  const entries = Object.entries(value).map(
    ([k, v]) => `${IDENTIFIER.test(k) ? k : tsString(k)}: ${tsLiteral(v)}`,
  )
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`
}

const TS_FUNCTION = { secret: 'secret', server: 'server', public: 'publicKey' } as const

/** The TypeScript type of a key. An enum key adds its class to `enums`, other types an import. */
function tsType(key: KeyModel, imports: Set<string>, enums: string[]): string {
  if (key.type !== 'enum') {
    imports.add(key.type)
    return key.type
  }
  const type = pascalCase(key.name)
  const members = (key.values ?? []).map(
    v => `  static ${pascalCase(v)} = ${type}.of(${tsString(v)})`,
  )
  enums.push(`export class ${type} extends Enum {\n${members.join('\n')}\n}`)
  return type
}

function tsArguments(key: KeyModel, type: string): string[] {
  const def = typedDefault(key)
  const args = [type]
  // `publicKey(json, text)` reads a text as JSON, so a json string keeps its quotation marks.
  if (def !== undefined)
    args.push(tsLiteral(key.type === 'json' && typeof def === 'string' ? JSON.stringify(def) : def))
  if (key.optional) args.push(...(def === undefined ? ['undefined'] : []), '{ optional: true }')
  return args
}

function tsCoreImport(imports: Set<string>): string {
  const names = [...imports].sort()
  const single = `import { ${names.join(', ')} } from '@till-ts/core'`
  if (single.length <= WIDTH) return single
  return `import {\n${names.map(n => `  ${n},`).join('\n')}\n} from '@till-ts/core'`
}

export function generateTypeScript(manifest: ManifestModel): string {
  const imports = new Set<string>(['defineManifest'])
  const enums: string[] = []
  const lines: string[] = []
  for (const key of manifest.keys) {
    const fn = TS_FUNCTION[key.kind]
    imports.add(fn)
    const args = tsArguments(key, tsType(key, imports, enums))
    if (key.description) lines.push(`  /** ${key.description.replace(/\*\//g, '* /')} */`)
    lines.push(`  ${key.name}: ${fn}(${args.join(', ')}),`)
  }
  const out = [`// ${HEADER}`]
  if (enums.length > 0) out.push(`import { Enum } from '@real-enums/core'`)
  out.push(tsCoreImport(imports), '')
  for (const e of enums) out.push(e, '')
  out.push(`export const manifest = defineManifest({`, ...lines, `})`, '')
  return out.join('\n')
}

// Ruby.

function rubyString(text: string): string {
  return JSON.stringify(text).replace(/#(?=[{$@])/g, '\\#')
}

function rubyLiteral(value: Json): string {
  if (value === null) return 'nil'
  if (typeof value === 'string') return rubyString(value)
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return `[${value.map(rubyLiteral).join(', ')}]`
  const entries = Object.entries(value).map(([k, v]) => `${rubyString(k)} => ${rubyLiteral(v)}`)
  return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`
}

const rubyWords = (values: string[]) =>
  values.every(v => /^[^\s\\[\]]+$/.test(v))
    ? `%w[${values.join(' ')}]`
    : `[${values.map(rubyString).join(', ')}]`

export function generateRuby(manifest: ManifestModel): string {
  const lines = manifest.keys.map(key => {
    const parts = [`:${key.name.toLowerCase()}`, `:${key.type}`, `kind: :${key.kind}`]
    if (key.values) parts.push(`values: ${rubyWords(key.values)}`)
    const def = typedDefault(key)
    if (def !== undefined) parts.push(`default: ${rubyLiteral(def)}`)
    if (key.optional) parts.push('optional: true')
    if (key.description) parts.push(`description: ${rubyString(key.description)}`)
    return `  key ${parts.join(', ')}`
  })
  return [
    '# frozen_string_literal: true',
    '',
    `# ${HEADER}`,
    'Till.define do',
    ...lines,
    'end',
    '',
  ].join('\n')
}

// Python.

function pythonObject(value: { [key: string]: Json }): string {
  const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pythonLiteral(v)}`)
  return `{${entries.join(', ')}}`
}

const PYTHON_CONSTANTS = new Map<Json, string>([
  [null, 'None'],
  [true, 'True'],
  [false, 'False'],
])

function pythonLiteral(value: Json): string {
  const constant = PYTHON_CONSTANTS.get(value)
  if (constant !== undefined) return constant
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map(pythonLiteral).join(', ')}]`
  return pythonObject(value as { [key: string]: Json })
}

const PYTHON_TYPE: Record<string, string> = {
  string: 'str',
  int: 'int',
  number: 'float',
  bool: 'bool',
  url: 'Url',
  json: 'Json',
}

const PYTHON_KIND = { secret: 'Secret', server: 'Server', public: 'Public' } as const

/** The Python type of a key, and what it needs: `Literal` for an enum, an import for a class. */
function pythonType(key: KeyModel, imports: Set<string>): { type: string; literal: boolean } {
  if (key.type === 'enum') {
    const values = (key.values ?? []).map(v => JSON.stringify(v)).join(', ')
    return { type: `Literal[${values}]`, literal: true }
  }
  const type = PYTHON_TYPE[key.type]!
  if (!['str', 'int', 'float', 'bool'].includes(type)) imports.add(type)
  return { type, literal: false }
}

/** The text between the quotation marks of a docstring: a mark at the end would close it. */
const pythonDocstring = (text: string) =>
  text.replace(/\\|"""|"$/g, match => match.replace(/./g, '\\$&'))

function pythonLines(key: KeyModel, kind: string, type: string): string[] {
  const def = typedDefault(key)
  const none = key.optional && def === undefined ? ' | None' : ''
  let line = `    ${key.name.toLowerCase()}: ${kind}[${type}${none}]`
  if (def !== undefined) line += ` = ${pythonLiteral(def)}`
  else if (key.optional) line += ' = None'
  if (!key.description) return [line]
  return [line, `    """${pythonDocstring(key.description)}"""`]
}

export function generatePython(manifest: ManifestModel): string {
  const imports = new Set<string>(['TillEnv'])
  let literal = false
  const lines: string[] = []
  for (const key of manifest.keys) {
    const kind = PYTHON_KIND[key.kind]
    imports.add(kind)
    const typed = pythonType(key, imports)
    literal ||= typed.literal
    lines.push(...pythonLines(key, kind, typed.type))
  }
  const out = [`# ${HEADER}`]
  if (literal) out.push('from typing import Literal', '')
  out.push(`from till import ${[...imports].sort().join(', ')}`, '', '')
  out.push('class Env(TillEnv):', ...lines, '', '', 'env = Env()', '')
  return out.join('\n')
}

export type Language = 'ts' | 'ruby' | 'python'

export const GENERATORS: Record<Language, (manifest: ManifestModel) => string> = {
  ts: generateTypeScript,
  ruby: generateRuby,
  python: generatePython,
}
