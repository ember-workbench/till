// Parses and checks `till.yml` (SPEC sections 2 to 5, 7, 11 to 13). Only the TypeScript core
// reads the manifest. This file needs the `yaml` package; the main entry does not, so edge code
// can import the manifest entry.
import { LineCounter, parseDocument } from 'yaml'

import { parseValue } from '../references.js'
import type { Kind, TypeName } from '../types.js'
import { CoercionError, KINDS, TYPE_NAMES, typeFor } from '../types.js'
import type { EnvironmentModel, KeyModel, ManifestModel, ParseResult, ValueModel } from './model.js'
import { readGen, readLive, readTargets } from './read-targets.js'
import type { Raw, RawMap } from './read-util.js'
import { Report, isList, isMap, isOneOf, isText } from './read-util.js'

export { parseInterval } from './read-util.js'

const ENV_NAME = /^[a-z][a-z0-9_-]*$/
const KEY_NAME = /^[A-Z][A-Z0-9_]*$/
const TOP_LEVEL = ['version', 'environments', 'keys', 'targets', 'live', 'gen']
const ENV_FIELDS: Record<string, string[]> = {
  aws: ['region', 'profile'],
  op: ['account'],
  vault: ['address', 'namespace'],
}
const KEY_FIELDS = ['kind', 'type', 'values', 'default', 'optional', 'description']

// Environments.

const isTextMap = (v: Raw | undefined, allowed: string[]): boolean =>
  isMap(v) && Object.keys(v).every(k => allowed.includes(k)) && Object.values(v).every(isText)

function readEnvironmentField(
  env: EnvironmentModel,
  [field, value]: [string, Raw],
  report: Report,
): void {
  const path = `environments.${env.name}`
  if (field === 'local') {
    if (value !== 'true' && value !== 'false')
      report.fail('E011', `${path}.local`, 'local must be true or false')
    env.local = value === 'true'
  } else if (!Object.hasOwn(ENV_FIELDS, field)) {
    report.fail('E011', `${path}.${field}`, `unknown environment field "${field}"`)
  } else if (isTextMap(value, ENV_FIELDS[field]!))
    (env as unknown as Record<string, unknown>)[field] = value
  else
    report.fail('E011', `${path}.${field}`, `${field} takes only: ${ENV_FIELDS[field]!.join(', ')}`)
}

function readEnvironment(name: string, raw: Raw, report: Report): EnvironmentModel | null {
  const path = `environments.${name}`
  if (!ENV_NAME.test(name)) {
    report.fail(
      'E010',
      path,
      `"${name}" is not a valid environment name (lower case, digits, - and _)`,
    )
    return null
  }
  const settings = raw === null || raw === '' ? {} : raw
  if (!isMap(settings)) {
    report.fail('E011', path, 'an environment must be a map')
    return null
  }
  const env: EnvironmentModel = { name, local: false }
  for (const entry of Object.entries(settings)) readEnvironmentField(env, entry, report)
  return env
}

function readEnvironments(raw: Raw | undefined, report: Report): EnvironmentModel[] {
  if (!isMap(raw)) {
    report.fail('E003', 'environments', 'environments must be a map')
    return []
  }
  const environments: EnvironmentModel[] = []
  for (const [name, value] of Object.entries(raw)) {
    const env = readEnvironment(name, value, report)
    if (env) environments.push(env)
  }
  if (Object.keys(raw).length === 0)
    report.fail('E012', 'environments', 'the manifest has no environment')
  return environments
}

// Keys.

/** What the checks of one key need to know about the environments. */
interface EnvironmentSets {
  environments: EnvironmentModel[]
  /** The names of the valid environments. */
  valid: Set<string>
  /** The names of all environments, valid or not. */
  all: Set<string>
  local: Set<string>
  report: Report
}

/** The fields of a key that each check reads. */
interface KeyInput {
  name: string
  path: string
  raw: RawMap
  kind: Raw | undefined
}

interface KeyType {
  type: Raw
  /** False when the type or its values are wrong, so a default cannot be checked. */
  ok: boolean
  values?: string[]
}

const isUniqueTexts = (v: Raw | undefined): v is string[] =>
  isList(v) && v.length > 0 && v.every(isText) && new Set(v).size === v.length

function readEnumValues(input: KeyInput, type: Raw, report: Report): KeyType {
  const { raw, path } = input
  if (raw.values === undefined) {
    if (type !== 'enum') return { type, ok: true }
    report.fail('E023', `${path}.values`, 'an enum needs values')
    return { type, ok: false }
  }
  if (type !== 'enum') {
    report.fail('E024', `${path}.values`, 'values is only for an enum key')
    return { type, ok: true }
  }
  if (isUniqueTexts(raw.values)) return { type, ok: true, values: raw.values }
  report.fail('E023', `${path}.values`, 'an enum needs a list of unique strings')
  return { type, ok: false }
}

function readKeyType(input: KeyInput, report: Report): KeyType {
  const type = input.raw.type ?? 'string'
  if (isOneOf(TYPE_NAMES, type)) return readEnumValues(input, type, report)
  report.fail('E022', `${input.path}.type`, `type must be one of: ${TYPE_NAMES.join(', ')}`)
  return { ...readEnumValues(input, type, report), ok: false }
}

function checkDefaultValue(input: KeyInput, keyType: KeyType, report: Report): void {
  try {
    typeFor(keyType.type as TypeName, keyType.values).coerce(input.raw.default as string)
  } catch (error) {
    if (!(error instanceof CoercionError)) throw error
    report.fail(
      'E025',
      `${input.path}.default`,
      `the default is not valid: type ${String(keyType.type)}: ${error.message}`,
    )
  }
}

function readDefault(input: KeyInput, keyType: KeyType, report: Report): string | undefined {
  const { raw, path } = input
  if (raw.default === undefined || raw.default === null) return undefined
  if (input.kind === 'secret') {
    report.fail(
      'E031',
      `${path}.default`,
      'a secret key cannot have a default: put the value in a store',
    )
    return undefined
  }
  if (!isText(raw.default)) {
    report.fail('E025', `${path}.default`, 'the default must be a scalar')
    return undefined
  }
  if (keyType.ok) checkDefaultValue(input, keyType, report)
  return raw.default
}

function readEnvironmentValue(
  input: KeyInput,
  [field, value]: [string, Raw],
  sets: EnvironmentSets,
): ValueModel | undefined {
  const { report } = sets
  const path = `${input.path}.${field}`
  if (KEY_FIELDS.includes(field)) return undefined
  if (!sets.all.has(field)) {
    report.fail('E027', path, `"${field}" is not a key field or an environment`)
    return undefined
  }
  if (!sets.valid.has(field) || value === null) return undefined
  return readValue(input, [field, value], sets)
}

/** The reference or the literal of a value in a valid environment. */
function readValue(
  input: KeyInput,
  [field, value]: [string, Raw],
  sets: EnvironmentSets,
): ValueModel | undefined {
  const { report } = sets
  const path = `${input.path}.${field}`
  if (!isText(value)) {
    report.fail('E028', path, 'a value must be a reference or a literal')
    return undefined
  }
  const parsed = parseValue(value)
  if (parsed.type === 'error') {
    report.fail('E028', path, parsed.message)
    return undefined
  }
  if (parsed.type === 'literal') checkSecretLiteral(input, field, sets)
  return parsed
}

function readEnvironmentValues(input: KeyInput, sets: EnvironmentSets): Record<string, ValueModel> {
  const values: Record<string, ValueModel> = {}
  for (const entry of Object.entries(input.raw)) {
    const parsed = readEnvironmentValue(input, entry, sets)
    if (parsed) values[entry[0]] = parsed
  }
  return values
}

/** A secret key has a literal only in a local environment. */
function checkSecretLiteral(input: KeyInput, field: string, sets: EnvironmentSets): void {
  if (input.kind !== 'secret' || sets.local.has(field)) return
  sets.report.fail(
    'E026',
    `${input.path}.${field}`,
    `a secret value cannot be a literal in "${field}": "${field}" is not local. Put the value in a store and use a reference.`,
  )
}

const hasValue = (raw: RawMap, field: string): boolean =>
  Object.hasOwn(raw, field) && raw[field] !== null

function checkMissingValues(key: KeyModel, input: KeyInput, sets: EnvironmentSets) {
  // A key with a bad kind, or with a default (valid or not), has its own error already.
  const hasDefault = hasValue(input.raw, 'default')
  if (!KINDS.includes(input.kind as Kind) || hasDefault || key.optional) return
  for (const env of sets.environments) {
    if (!hasValue(input.raw, env.name))
      sets.report.fail(
        'E029',
        `${input.path}.${env.name}`,
        `${key.name} has no value in ${env.name}, and no default. Add a value, a default, or optional: true.`,
      )
  }
}

function checkOptional(input: KeyInput, report: Report): void {
  const { optional } = input.raw
  if (optional !== undefined && optional !== 'true' && optional !== 'false')
    report.fail('E027', `${input.path}.optional`, 'optional must be true or false')
}

function readKey(name: string, raw: Raw, sets: EnvironmentSets): KeyModel | null {
  const { report } = sets
  const path = `keys.${name}`
  if (!KEY_NAME.test(name))
    report.fail('E020', path, `"${name}" is not a valid key name (upper case, digits and _)`)
  if (!isMap(raw)) {
    report.fail('E021', path, 'a key must be a map with a kind')
    return null
  }
  const input: KeyInput = { name, path, raw, kind: raw.kind }
  if (!isOneOf(KINDS, input.kind))
    report.fail('E021', `${path}.kind`, 'kind must be secret, server or public')
  const keyType = readKeyType(input, report)
  const key: KeyModel = {
    name,
    kind: input.kind as Kind,
    type: keyType.type as TypeName,
    optional: raw.optional === 'true',
    values_by_env: {},
  }
  if (keyType.values) key.values = keyType.values
  checkOptional(input, report)
  if (isText(raw.description)) key.description = raw.description
  const def = readDefault(input, keyType, report)
  if (def !== undefined) key.default = def
  key.values_by_env = readEnvironmentValues(input, sets)
  checkMissingValues(key, input, sets)
  return key
}

function readKeys(raw: Raw | undefined, sets: EnvironmentSets): KeyModel[] {
  const { report } = sets
  if (!isMap(raw)) {
    report.fail('E003', 'keys', 'keys must be a map')
    return []
  }
  const keys: KeyModel[] = []
  for (const [name, value] of Object.entries(raw)) {
    const key = readKey(name, value, sets)
    if (key) keys.push(key)
  }
  return keys
}

// The whole manifest.

/**
 * A message of the YAML parser with no text of the file: that text can be a secret. The parser
 * puts it after a colon, after the words of a bad escape, or in the name of a tag.
 */
const withoutSource = (message: string) =>
  message
    .replace(/(?<! ): [\s\S]*$/, '')
    .replace(/^(Invalid escape sequence) [\s\S]*$/, '$1')
    .replace(/^The [\s\S]* (tag has no suffix)$/, 'The $1')

const notYaml = (messages: string[]): { failure: ParseResult } => ({
  failure: {
    ok: false,
    errors: messages.map(message => ({ code: 'E000', path: '', message })),
  },
})

function readRoot(text: string): { root: RawMap } | { failure: ParseResult } {
  const lineCounter = new LineCounter()
  const doc = parseDocument(text, {
    schema: 'failsafe',
    uniqueKeys: true,
    lineCounter,
    // The pretty form of a message shows the line of the file.
    prettyErrors: false,
  })
  if (doc.errors.length > 0)
    return notYaml(
      doc.errors.map(e => {
        const { line, col } = lineCounter.linePos(e.pos[0])
        return `${withoutSource(e.message)} at line ${line}, column ${col}`
      }),
    )
  let root: Raw
  try {
    root = doc.toJS() as Raw
  } catch (error) {
    // An alias with no anchor, or too many aliases.
    return notYaml([withoutSource((error as Error).message)])
  }
  if (!isMap(root))
    return {
      failure: {
        ok: false,
        errors: [{ code: 'E003', path: '', message: 'till.yml is not a map' }],
      },
    }
  return { root }
}

function checkTopLevel(root: RawMap, report: Report): void {
  for (const field of Object.keys(root))
    if (!TOP_LEVEL.includes(field)) report.fail('E002', field, `unknown top-level field "${field}"`)
  if (root.version !== '1') report.fail('E001', 'version', 'version must be 1')
}

function environmentSets(
  root: RawMap,
  environments: EnvironmentModel[],
  report: Report,
): EnvironmentSets {
  return {
    environments,
    valid: new Set(environments.map(e => e.name)),
    all: new Set(isMap(root.environments) ? Object.keys(root.environments) : []),
    local: new Set(environments.filter(e => e.local).map(e => e.name)),
    report,
  }
}

/**
 * Parses `till.yml`. The YAML is read with the failsafe schema, so each scalar is its text:
 * `8` is the literal "8", as SPEC section 7 says.
 */
export function parseManifest(text: string): ParseResult {
  const read = readRoot(text)
  if ('failure' in read) return read.failure
  const { root } = read
  const report = new Report()
  checkTopLevel(root, report)
  const environments = readEnvironments(root.environments, report)
  const sets = environmentSets(root, environments, report)
  const keys = readKeys(root.keys, sets)
  const targets = readTargets(root.targets, sets.valid, report)
  const live = readLive(root.live, root.targets, report)
  const gen = readGen(root.gen, report)
  if (report.errors.length > 0) return { ok: false, errors: report.errors }
  const manifest: ManifestModel = {
    version: 1,
    environments,
    keys,
    targets,
    ...(live ? { live } : {}),
    gen,
  }
  return { ok: true, errors: [], manifest }
}
