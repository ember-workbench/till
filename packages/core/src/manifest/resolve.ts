// Resolution of an environment (SPEC section 8): read each reference from its store, in batches,
// then coerce each value. Nothing here prints or writes a value.
import type { Description, Provider, ProviderContext, Resolution, StoreError } from '../provider.js'
import { storeError } from '../provider.js'
import type { Reference, Scheme } from '../references.js'
import { STORE_NAMES } from '../references.js'
import { CoercionError, typeFor } from '../types.js'
import type { EnvironmentModel, KeyModel, ManifestModel, SourceModel } from './index.js'
import { sourceOf } from './index.js'

export type Providers = Partial<Record<Scheme, Provider>>

export type KeyStatus = 'ok' | 'missing' | 'invalid' | 'error' | 'none'

export interface KeyResult {
  key: KeyModel
  source: SourceModel
  status: KeyStatus
  /** The string from the store, the literal or the default. Never print it. */
  raw?: string
  /** The typed value. Never print it. */
  value?: unknown
  version?: string
  /** The coercion message, for `invalid`. */
  invalid?: string
  /** The store error, for `error`. */
  error?: StoreError
}

export interface StoreUse {
  scheme: Scheme
  name: string
  keys: number
  calls?: number
}

export interface ResolveResult {
  environment: string
  keys: KeyResult[]
  /** The env vars for `till run`: the string of each key with a value. Never print them. */
  envVars: Record<string, string>
  /** The typed values. Never print them. */
  values: Record<string, unknown>
  ok: boolean
  stores: StoreUse[]
}

export interface ResolveOptions {
  /** Only these keys. Default: all keys. */
  keys?: string[]
  /** Only the versions (with `describe`): no value is read. For `check --refs-only` and watch. */
  describeOnly?: boolean
}

/** The first 12 hex digits of the SHA-256 of the text. */
export async function shortHash(text: string, length = 12): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length)
}

export function contextFor(
  environment: EnvironmentModel,
  env: Record<string, string | undefined>,
): ProviderContext {
  return {
    environment: environment.name,
    env,
    ...(environment.aws ? { aws: environment.aws } : {}),
    ...(environment.op ? { op: environment.op } : {}),
    ...(environment.vault ? { vault: environment.vault } : {}),
  }
}

type Answers = Map<string, Resolution | Description>
type Source = { key: KeyModel; source: SourceModel }

/** One batch of references for each store, with no duplicates. */
function batchReferences(sources: Source[]): Map<Scheme, Map<string, Reference>> {
  const batches = new Map<Scheme, Map<string, Reference>>()
  for (const { source } of sources) {
    if (source.type !== 'reference') continue
    const { reference } = source
    const batch = batches.get(reference.scheme) ?? new Map<string, Reference>()
    batch.set(reference.raw, reference)
    batches.set(reference.scheme, batch)
  }
  return batches
}

function failAll(references: Reference[], error: StoreError, answers: Answers): void {
  for (const r of references) answers.set(r.raw, { ok: false, error })
}

/** Asks one provider for one batch. A provider that throws gives an error for each reference. */
async function askProvider(
  provider: Provider,
  references: Reference[],
  run: Run,
): Promise<{ answers: Answers } | { failed: StoreError }> {
  const { context, options } = run
  try {
    const answers = options.describeOnly
      ? await provider.describe(references, context)
      : await provider.resolve(references, context)
    return { answers }
  } catch (cause) {
    // A provider must not throw, but if one does, its message can hold anything: keep only
    // the class of the error.
    const name = cause instanceof Error ? cause.name : 'error'
    return { failed: storeError('unavailable', `${provider.name} failed (${name})`) }
  }
}

/** The state that one run of `resolveEnvironment` shares between its steps. */
interface Run {
  providers: Providers
  context: ProviderContext
  options: ResolveOptions
  sources: Source[]
  answers: Answers
  stores: StoreUse[]
}

async function readStore(run: Run, scheme: Scheme, batch: Map<string, Reference>): Promise<void> {
  const references = [...batch.values()]
  const provider = run.providers[scheme]
  run.stores.push({
    scheme,
    name: STORE_NAMES[scheme],
    keys: run.sources.filter(
      s => s.source.type === 'reference' && s.source.reference.scheme === scheme,
    ).length,
  })
  if (!provider) {
    const error = storeError('unavailable', `no provider for ${scheme}:// references`)
    failAll(references, error, run.answers)
    return
  }
  const asked = await askProvider(provider, references, run)
  if ('failed' in asked) {
    failAll(references, asked.failed, run.answers)
    return
  }
  // The provider answer is read as before: any object with `get`, and no check of its type.
  const result = asked.answers
  for (const r of references)
    run.answers.set(
      r.raw,
      result.get(r.raw) ?? {
        ok: false,
        error: storeError('unavailable', `${provider.name} gave no answer for ${r.raw}`),
      },
    )
}

/** The raw string and version of a key, or the final result when the key has none. */
async function readSource(
  source: SourceModel,
  key: KeyModel,
  answers: Answers,
): Promise<KeyResult> {
  const result: KeyResult = { key, source, status: 'ok' }
  if (source.type === 'none') {
    result.status = key.optional ? 'none' : 'missing'
    return result
  }
  if (source.type === 'reference') {
    const answer = answers.get(source.reference.raw)!
    if (!answer.ok) {
      result.status = 'error'
      result.error = answer.error
      return result
    }
    result.version = answer.version
    if ('value' in answer) result.raw = answer.value
    return result
  }
  result.raw = source.value
  result.version = `${source.type}:${await shortHash(source.value)}`
  return result
}

/** Coerces the raw string of a key into its typed value, or marks the key invalid. */
function coerceResult(result: KeyResult): void {
  const { key, raw } = result
  if (raw === undefined) return
  try {
    result.value = typeFor(key.type, key.values).coerce(raw)
  } catch (error) {
    if (!(error instanceof CoercionError)) throw error
    result.status = 'invalid'
    result.invalid = `type ${key.type}: ${error.message}`
  }
}

/** The result of each key, in order, with the strings and the typed values of the good keys. */
async function readResults(run: Run) {
  const results: KeyResult[] = []
  const envVars: Record<string, string> = {}
  const values: Record<string, unknown> = {}
  for (const { key, source } of run.sources) {
    const result = await readSource(source, key, run.answers)
    if (result.status === 'ok') coerceResult(result)
    if (result.status === 'ok' && result.raw !== undefined) {
      envVars[key.name] = result.raw
      values[key.name] = result.value
    }
    results.push(result)
  }
  return { results, envVars, values }
}

/**
 * Resolves the keys of one environment.
 */
// skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
export async function resolveEnvironment(
  manifest: ManifestModel,
  environment: EnvironmentModel,
  providers: Providers,
  context: ProviderContext,
  options: ResolveOptions = {},
): Promise<ResolveResult> {
  const keys = manifest.keys.filter(k => !options.keys || options.keys.includes(k.name))
  const sources = keys.map(key => ({ key, source: sourceOf(key, environment.name) }))
  const run: Run = { providers, context, options, sources, answers: new Map(), stores: [] }
  await Promise.all(
    [...batchReferences(sources)].map(([scheme, batch]) => readStore(run, scheme, batch)),
  )
  run.stores.sort((a, b) => a.name.localeCompare(b.name))

  const { results, envVars, values } = await readResults(run)
  return {
    environment: environment.name,
    keys: results,
    envVars,
    values,
    ok: results.every(r => r.status === 'ok' || r.status === 'none'),
    stores: run.stores,
  }
}
