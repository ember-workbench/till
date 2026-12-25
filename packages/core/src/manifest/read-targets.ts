// The readers of the targets, the live updates and the generated code of `till.yml`.
import { parseValue } from '../references.js'
import type { Kind } from '../types.js'
import { KINDS } from '../types.js'
import type { GenModel, LiveModel, Publisher, TargetModel, TargetType } from './model.js'
import { LIVE_EVENTS, PUBLISHERS, TARGET_TYPES } from './model.js'
import type { Raw, RawMap, Report } from './read-util.js'
import { isList, isMap, isOneOf, isText, parseInterval } from './read-util.js'

const LIVE_URL = /^(wss?|https?):\/\/\S+$/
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

// Targets.

/** A target of the manifest, with the path of its errors. */
interface TargetInput {
  path: string
  raw: RawMap
  report: Report
}

function readTargetOptions(input: TargetInput, type: TargetType): Record<string, string> {
  const { path, raw, report } = input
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

function readTargetEnvironments(input: TargetInput, valid: Set<string>): Record<string, string> {
  const { path, report } = input
  const raw = input.raw.environments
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
  [name, raw]: [string, Raw],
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
  const input = { path, raw, report }
  const options = readTargetOptions(input, type as TargetType)
  const token = readTargetToken(raw.token, path, report)
  const environments = readTargetEnvironments(input, valid)
  const kinds = readTargetKinds(raw.kinds, path, report)
  if (report.errors.length !== before || token === null) return null
  return { name, type: type as TargetType, token, environments, kinds, options }
}

export function readTargets(
  raw: Raw | undefined,
  valid: Set<string>,
  report: Report,
): TargetModel[] {
  if (raw === undefined) return []
  if (!isMap(raw)) {
    report.fail('E040', 'targets', 'targets must be a map')
    return []
  }
  const targets: TargetModel[] = []
  for (const entry of Object.entries(raw)) {
    const target = readTarget(entry, valid, report)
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
    if (!(isMap(targets) && Object.hasOwn(targets, name)))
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

export function readLive(raw: Raw | undefined, targets: Raw | undefined, report: Report) {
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

export function readGen(raw: Raw | undefined, report: Report): GenModel {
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
