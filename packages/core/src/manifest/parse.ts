// Parses and checks `till.yml` (SPEC sections 2 to 5, 7, 11 to 13). Only the TypeScript core
// reads the manifest. This file needs the `yaml` package; the main entry does not, so edge code
// can import the manifest entry.
import { parseDocument } from 'yaml'

import { parseValue } from '../references.js'
import type { Kind, TypeName } from '../types.js'
import { CoercionError, KINDS, TYPE_NAMES, typeFor } from '../types.js'
import type {
  EnvironmentModel,
  GenModel,
  KeyModel,
  LiveModel,
  ManifestError,
  ManifestModel,
  ParseResult,
  Publisher,
  TargetModel,
  TargetType,
  ValueModel,
} from './model.js'
import { LIVE_EVENTS, PUBLISHERS, TARGET_TYPES } from './model.js'

const ENV_NAME = /^[a-z][a-z0-9_-]*$/
const KEY_NAME = /^[A-Z][A-Z0-9_]*$/
const INTERVAL = /^([0-9]+)(ms|s|m|h)$/
const LIVE_URL = /^(wss?|https?):\/\/\S+$/
const TOP_LEVEL = ['version', 'environments', 'keys', 'targets', 'live', 'gen']
const ENV_FIELDS: Record<string, string[]> = {
  aws: ['region', 'profile'],
  op: ['account'],
  vault: ['address', 'namespace'],
}
const KEY_FIELDS = ['kind', 'type', 'values', 'default', 'optional', 'description']
const TARGET_OWN_FIELDS = ['type', 'token', 'environments', 'kinds']
const LIVE_FIELDS = ['publish', 'url', 'token', 'interval', 'events', 'sync_on_change']
const GEN_FIELDS = ['ts', 'ruby', 'python']
const TARGET_FIELDS: Record<TargetType, { required: string[]; optional: string[] }> = {
  vercel: { required: ['project'], optional: ['team'] },
  netlify: { required: ['site', 'account'], optional: [] },
  heroku: { required: [], optional: [] },
  render: { required: [], optional: [] },
  fly: { required: [], optional: [] },
  github: { required: ['repo'], optional: [] },
  cloudflare: { required: ['account'], optional: [] },
}

type Raw = string | null | Raw[] | { [key: string]: Raw }
type RawMap = { [key: string]: Raw }

const isMap = (v: Raw | undefined): v is RawMap =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isList = (v: Raw | undefined): v is Raw[] => Array.isArray(v)
const isText = (v: Raw | undefined): v is string => typeof v === 'string'
const isOneOf = (list: readonly string[], v: Raw | undefined): v is string =>
  isText(v) && list.includes(v)

const MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** `60s` and the like, in milliseconds, or `null`. */
export function parseInterval(text: string): number | null {
  const match = INTERVAL.exec(text)
  return match ? Number(match[1]) * MS[match[2]!]! : null
}

/** The errors of one parse, in the order that the checks find them. */
class Report {
  readonly errors: ManifestError[] = []

  fail(code: string, path: string, message: string): void {
    this.errors.push({ code, path, message })
  }
}

// Environments.

const isTextMap = (v: Raw | undefined, allowed: string[]): boolean =>
  isMap(v) && Object.keys(v).every(k => allowed.includes(k)) && Object.values(v).every(isText)

function readEnvironmentField(
  env: EnvironmentModel,
  path: string,
  field: string,
  value: Raw,
  report: Report,
): void {
  if (field === 'local') {
    if (value !== 'true' && value !== 'false')
      report.fail('E011', `${path}.local`, 'local must be true or false')
    env.local = value === 'true'
  } else if (!(field in ENV_FIELDS)) {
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
  for (const [field, value] of Object.entries(settings))
    readEnvironmentField(env, path, field, value, report)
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
  const list = raw.values
  if (
    !isList(list) ||
    list.length === 0 ||
    !list.every(isText) ||
    new Set(list).size !== list.length
  ) {
    report.fail('E023', `${path}.values`, 'an enum needs a list of unique strings')
    return { type, ok: false }
  }
  return { type, ok: true, values: list as string[] }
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
  field: string,
  value: Raw,
  sets: EnvironmentSets,
  report: Report,
): ValueModel | undefined {
  const path = `${input.path}.${field}`
  if (KEY_FIELDS.includes(field)) return undefined
  if (!sets.all.has(field)) {
    report.fail('E027', path, `"${field}" is not a key field or an environment`)
    return undefined
  }
  if (!sets.valid.has(field) || value === null) return undefined
  if (!isText(value)) {
    report.fail('E028', path, 'a value must be a reference or a literal')
    return undefined
  }
  const parsed = parseValue(value)
  if (parsed.type === 'error') {
    report.fail('E028', path, parsed.message)
    return undefined
  }
  if (parsed.type === 'literal' && input.kind === 'secret' && !sets.local.has(field))
    report.fail(
      'E026',
      path,
      `a secret value cannot be a literal in "${field}": "${field}" is not local. Put the value in a store and use a reference.`,
    )
  return parsed
}

function checkMissingValues(key: KeyModel, input: KeyInput, sets: EnvironmentSets, report: Report) {
  // A key with a bad kind, or with a default (valid or not), has its own error already.
  const hasDefault = input.raw.default !== undefined && input.raw.default !== null
  if (!KINDS.includes(input.kind as Kind) || hasDefault || key.optional) return
  for (const env of sets.environments) {
    const value = input.raw[env.name]
    if (value === undefined || value === null)
      report.fail(
        'E029',
        `${input.path}.${env.name}`,
        `${key.name} has no value in ${env.name}, and no default. Add a value, a default, or optional: true.`,
      )
  }
}

function readKey(name: string, raw: Raw, sets: EnvironmentSets, report: Report): KeyModel | null {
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
  if (raw.optional !== undefined && raw.optional !== 'true' && raw.optional !== 'false')
    report.fail('E027', `${path}.optional`, 'optional must be true or false')
  if (isText(raw.description)) key.description = raw.description
  const def = readDefault(input, keyType, report)
  if (def !== undefined) key.default = def
  for (const [field, value] of Object.entries(raw)) {
    const parsed = readEnvironmentValue(input, field, value, sets, report)
    if (parsed) key.values_by_env[field] = parsed
  }
  checkMissingValues(key, input, sets, report)
  return key
}

function readKeys(raw: Raw | undefined, sets: EnvironmentSets, report: Report): KeyModel[] {
  if (!isMap(raw)) {
    report.fail('E003', 'keys', 'keys must be a map')
    return []
  }
  const keys: KeyModel[] = []
  for (const [name, value] of Object.entries(raw)) {
    const key = readKey(name, value, sets, report)
    if (key) keys.push(key)
  }
  return keys
}

// Targets.

function readTargetOptions(
  raw: RawMap,
  type: TargetType,
  path: string,
  report: Report,
): Record<string, string> {
  const fields = TARGET_FIELDS[type]
  const known = [...fields.required, ...fields.optional]
  const options: Record<string, string> = {}
  for (const [field, value] of Object.entries(raw)) {
    if (TARGET_OWN_FIELDS.includes(field)) continue
    if (!known.includes(field))
      report.fail('E040', `${path}.${field}`, `unknown ${type} target field "${field}"`)
    else if (!isText(value)) report.fail('E040', `${path}.${field}`, `${field} must be text`)
    else options[field] = value
  }
  for (const field of fields.required)
    if (!(field in options))
      report.fail('E040', `${path}.${field}`, `a ${type} target needs ${field}`)
  return options
}

/** A token is a reference or `env:NAME`, never a literal. */
const isTokenText = (token: string): boolean =>
  token.startsWith('env:') || parseValue(token).type === 'reference'

function readTargetToken(raw: Raw | undefined, path: string, report: Report): string | null {
  if (!isText(raw)) {
    report.fail('E040', `${path}.token`, 'a target needs a token: a reference or env:NAME')
    return null
  }
  if (!isTokenText(raw))
    report.fail(
      'E040',
      `${path}.token`,
      'the token must be a reference or env:NAME, never a literal',
    )
  return raw
}

function readTargetEnvironments(
  raw: Raw | undefined,
  valid: Set<string>,
  path: string,
  report: Report,
): Record<string, string> {
  const map: Record<string, string> = {}
  if (!isMap(raw) || Object.keys(raw).length === 0) {
    report.fail(
      'E040',
      `${path}.environments`,
      'a target needs environments: a map of manifest environment to target environment',
    )
    return map
  }
  for (const [env, value] of Object.entries(raw)) {
    const envPath = `${path}.environments.${env}`
    if (!valid.has(env))
      report.fail('E040', envPath, `"${env}" is not an environment of the manifest`)
    else if (!isText(value)) report.fail('E040', envPath, 'the target environment must be text')
    else map[env] = value
  }
  return map
}

function readTargetKinds(raw: Raw | undefined, path: string, report: Report): Kind[] {
  if (raw === undefined) return [...KINDS]
  if (!isList(raw) || !raw.every(k => isOneOf(KINDS, k))) {
    report.fail('E040', `${path}.kinds`, 'kinds must be a list of secret, server and public')
    return [...KINDS]
  }
  return raw as Kind[]
}

function readTarget(
  name: string,
  raw: Raw,
  valid: Set<string>,
  report: Report,
): TargetModel | null {
  const path = `targets.${name}`
  const before = report.errors.length
  if (!isMap(raw)) {
    report.fail('E040', path, 'a target must be a map')
    return null
  }
  const type = raw.type
  if (!isOneOf(TARGET_TYPES, type)) {
    report.fail('E040', `${path}.type`, `type must be one of: ${TARGET_TYPES.join(', ')}`)
    return null
  }
  const options = readTargetOptions(raw, type as TargetType, path, report)
  const token = readTargetToken(raw.token, path, report)
  const environments = readTargetEnvironments(raw.environments, valid, path, report)
  const kinds = readTargetKinds(raw.kinds, path, report)
  if (report.errors.length !== before || token === null) return null
  return { name, type: type as TargetType, token, environments, kinds, options }
}

function readTargets(raw: Raw | undefined, valid: Set<string>, report: Report): TargetModel[] {
  if (raw === undefined) return []
  if (!isMap(raw)) {
    report.fail('E040', 'targets', 'targets must be a map')
    return []
  }
  const targets: TargetModel[] = []
  for (const [name, value] of Object.entries(raw)) {
    const target = readTarget(name, value, valid, report)
    if (target) targets.push(target)
  }
  return targets
}

// Live updates.

function checkLiveToken(token: Raw | undefined, report: Report): void {
  if (token !== undefined && (!isText(token) || !isTokenText(token)))
    report.fail('E050', 'live.token', 'the token must be a reference or env:NAME')
}

function readLiveInterval(raw: Raw | undefined, report: Report): number | null {
  const interval = raw === undefined ? 60_000 : isText(raw) ? parseInterval(raw) : null
  if (interval === null)
    report.fail('E050', 'live.interval', 'interval must be a number and a unit, for example 60s')
  return interval
}

/** The target names that `sync_on_change` lists. A name must be a target of the manifest. */
function readSyncOnChange(
  raw: Raw | undefined,
  targets: Raw | undefined,
  report: Report,
): string[] | null {
  const list = raw === undefined ? [] : raw
  if (!isList(list) || !list.every(isText)) {
    report.fail('E050', 'live.sync_on_change', 'sync_on_change must be a list of target names')
    return null
  }
  for (const name of list)
    if (!(isMap(targets) && name in targets))
      report.fail('E050', 'live.sync_on_change', `"${name}" is not a target`)
  return list
}

/** Checks the fields in order, and gives the interval that it read. */
function checkLiveFields(raw: RawMap, report: Report): number | null {
  for (const field of Object.keys(raw))
    if (!LIVE_FIELDS.includes(field))
      report.fail('E050', `live.${field}`, `unknown live field "${field}"`)
  if (!isOneOf(PUBLISHERS, raw.publish))
    report.fail('E050', 'live.publish', `publish must be one of: ${PUBLISHERS.join(', ')}`)
  if (!isText(raw.url) || !LIVE_URL.test(raw.url))
    report.fail('E050', 'live.url', 'url must be a ws, wss, http or https URL')
  checkLiveToken(raw.token, report)
  const interval = readLiveInterval(raw.interval, report)
  if (raw.events !== undefined && !isOneOf(LIVE_EVENTS, raw.events))
    report.fail('E050', 'live.events', `events must be one of: ${LIVE_EVENTS.join(', ')}`)
  return interval
}

function readLive(raw: Raw | undefined, targets: Raw | undefined, report: Report) {
  if (raw === undefined) return undefined
  if (!isMap(raw)) {
    report.fail('E050', 'live', 'live must be a map')
    return undefined
  }
  const before = report.errors.length
  const interval = checkLiveFields(raw, report)
  const syncOnChange = readSyncOnChange(raw.sync_on_change, targets, report)
  if (report.errors.length !== before) return undefined
  const live = {
    publish: raw.publish as Publisher,
    url: raw.url as string,
    ...(raw.token === undefined ? {} : { token: raw.token as string }),
    interval: interval!,
    ...(raw.events === undefined ? {} : { events: raw.events as LiveModel['events'] & string }),
    syncOnChange: syncOnChange as string[],
  }
  return live as LiveModel
}

// Generated code.

function readGen(raw: Raw | undefined, report: Report): GenModel {
  const gen: GenModel = {}
  if (raw === undefined) return gen
  if (!isMap(raw)) {
    report.fail('E060', 'gen', 'gen must be a map')
    return gen
  }
  for (const [field, value] of Object.entries(raw)) {
    if (!GEN_FIELDS.includes(field))
      report.fail('E060', `gen.${field}`, 'gen takes only: ts, ruby, python')
    else if (!isText(value) || value === '')
      report.fail('E060', `gen.${field}`, 'a gen path must be text')
    else gen[field as keyof GenModel] = value
  }
  return gen
}

// The whole manifest.

function readRoot(text: string): { root: RawMap } | { failure: ParseResult } {
  const doc = parseDocument(text, { schema: 'failsafe', uniqueKeys: true })
  if (doc.errors.length > 0) {
    const errors = doc.errors.map(e => ({ code: 'E000', path: '', message: e.message }))
    return { failure: { ok: false, errors } }
  }
  const root = doc.toJS() as Raw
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

function environmentSets(root: RawMap, environments: EnvironmentModel[]): EnvironmentSets {
  return {
    environments,
    valid: new Set(environments.map(e => e.name)),
    all: new Set(isMap(root.environments) ? Object.keys(root.environments) : []),
    local: new Set(environments.filter(e => e.local).map(e => e.name)),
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
  const sets = environmentSets(root, environments)
  const keys = readKeys(root.keys, sets, report)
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
