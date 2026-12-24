// @till-ts/node: typed access to the keys of till.yml in Node.
//
//   const env = await load(manifest)   // manifest: the module that `till gen` writes
//   env.STRIPE_SECRET_KEY              // string
//   env.on('change', () => ...)        // after a live update reads a new value in place
//
// Under `till run`, `load()` reads process.env. Alone, it reads the stores with the core and the
// providers of the CLI, so no env var holds a value.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { Json, Provider, TillEnvOf, TypedManifest } from '@till-ts/core'
import {
  TillMissingKeysError,
  bootLine,
  checkEnv,
  injectPublicHtml,
  publicConfig,
  safeJson,
} from '@till-ts/core'
import type { EnvironmentModel, ManifestModel, Providers } from '@till-ts/core/manifest'
import {
  chooseEnvironment,
  contextFor,
  parseManifest,
  resolveEnvironment,
} from '@till-ts/core/manifest'
import { noticeRoom, parseNotice } from '@till-ts/dovetail'

export { TillMissingKeysError, noticeRoom }

export interface LoadOptions {
  /** The manifest environment. Default: TILL_ENV, then the first local environment. */
  env?: string
  /**
   * `env` reads the env vars (as under `till run`). `stores` reads the stores. `auto` (the
   * default) reads the env vars under `till run` (TILL_RUN=1) or when no till.yml is found.
   */
  mode?: 'auto' | 'env' | 'stores'
  /** The path of till.yml. Default: TILL_MANIFEST, then till.yml in the directory or a parent. */
  manifestPath?: string
  /** The store providers. Default: the installed @till-ts provider packages. */
  providers?: Providers
  /** The env vars. Default: process.env. */
  source?: Record<string, string | undefined>
  /** The directory where the search for till.yml starts. Default: process.cwd(). */
  cwd?: string
  /** Read the versions of the keys at this interval (stores mode), and read a changed key again. */
  watch?: boolean | { interval?: number }
  /** Gets the boot line, for example `console.info`. Default: no line. */
  log?: (line: string) => void
}

export interface KeyChange {
  key: string
  kind: 'secret' | 'server' | 'public'
  version: string | undefined
}

export interface TillControls {
  /** The manifest environment. */
  readonly environment: string
  /** Where the values came from. */
  readonly source: 'env' | 'stores'
  /** Calls `listener` after a new value is read in place. Returns a function that removes it. */
  on(event: 'change', listener: (changes: KeyChange[]) => void): () => void
  /** Reads the keys again (all keys if none are given). Returns the keys that changed. */
  refresh(keys?: string[]): Promise<KeyChange[]>
  /**
   * Takes a message from the Dovetail room `till/<env>/servers`. If it is a notice for this
   * environment, reads that key again. Returns the changes.
   */
  applyNotice(message: unknown): Promise<KeyChange[]>
  /** Stops the watch. */
  close(): void
}

/** The typed env: one read-only property for each key, and the controls. */
export type TillEnv<M extends TypedManifest> = TillEnvOf<M> & TillControls

/** An error of a store: the key names and the store messages, never a value. */
export class TillStoreError extends Error {
  override name = 'TillStoreError'
  constructor(
    readonly problems: { key: string; kind: string; message: string }[],
    readonly environment: string,
  ) {
    const width = Math.max(...problems.map(p => p.key.length))
    super(
      `${problems.length} ${problems.length === 1 ? 'key' : 'keys'} cannot be read for ${environment}\n` +
        problems.map(p => `  ${p.key.padEnd(width)}  ${p.kind}  ${p.message}`).join('\n') +
        `\nRun \`till check -e ${environment}\`.`,
    )
  }
}

const INTERNAL = Symbol.for('till.env')

interface State {
  manifest: TypedManifest
  values: Record<string, unknown>
}

/** Finds till.yml in the directory or a parent. */
export function findManifest(cwd: string, given?: string): string | undefined {
  if (given) return resolve(cwd, given)
  let dir = resolve(cwd)
  for (;;) {
    const path = join(dir, 'till.yml')
    if (existsSync(path)) return path
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

const PROVIDER_PACKAGES: Record<string, [string, string]> = {
  op: ['@till-ts/1password', 'onePassword'],
  'aws-sm': ['@till-ts/aws', 'awsSecretsManager'],
  'aws-ssm': ['@till-ts/aws', 'awsSsm'],
  vault: ['@till-ts/vault', 'vault'],
  'gcp-sm': ['@till-ts/gcp', 'gcpSecretManager'],
  'azure-kv': ['@till-ts/azure', 'azureKeyVault'],
}

/** The providers for the schemes of an environment, from the installed packages. */
async function installedProviders(
  model: ManifestModel,
  environment: EnvironmentModel,
): Promise<Providers> {
  const schemes = new Set<string>()
  for (const key of model.keys) {
    const value = key.values_by_env[environment.name]
    if (value?.type === 'reference') schemes.add(value.reference.scheme)
  }
  const providers: Providers = {}
  for (const scheme of schemes) {
    const [name, factory] = PROVIDER_PACKAGES[scheme]!
    let module: Record<string, () => Provider>
    try {
      module = (await import(name)) as Record<string, () => Provider>
    } catch {
      throw new Error(
        `Till: ${environment.name} reads ${scheme}:// references. Install ${name}, or run the app under \`till run\`.`,
      )
    }
    ;(providers as Record<string, Provider>)[scheme] = module[factory]!()
  }
  return providers
}

interface Reading {
  raw: Record<string, string | undefined>
  versions: Map<string, string | undefined>
}

/** How `load` reads the keys, and the environment that it reads. */
interface Source {
  environment: string
  useStores: boolean
  read: (keys?: string[]) => Promise<Reading>
  versionsOnly: (() => Promise<Map<string, string | undefined>>) | undefined
}

/** The live parts of a loaded env that `refresh`, the controls and the watch share. */
interface Session {
  manifest: TypedManifest
  state: State
  source: Source
  hint: string
  versions: Map<string, string | undefined>
  listeners: Set<(changes: KeyChange[]) => void>
  timer?: ReturnType<typeof setTimeout>
  closed: boolean
}

/** Reads and checks till.yml, and gives the model and the chosen environment. */
function openManifest(
  path: string | undefined,
  options: LoadOptions,
  source: Record<string, string | undefined>,
): { model: ManifestModel; env: EnvironmentModel } {
  if (!path || !existsSync(path))
    throw new Error(
      `Till: no till.yml found. Give manifestPath, or run the app under \`till run\`.`,
    )
  const parsed = parseManifest(readFileSync(path, 'utf8'))
  if (!parsed.ok)
    throw new Error(
      `Till: ${path} is not valid:\n${parsed.errors.map(e => `  ${e.code}  ${e.path ? `${e.path}: ` : ''}${e.message}`).join('\n')}`,
    )
  const chosen = chooseEnvironment(parsed.manifest, options.env, source.TILL_ENV)
  if (!chosen.ok) throw new Error(`Till: ${chosen.error}`)
  return { model: parsed.manifest, env: chosen.environment }
}

/** The reader of the stores for one environment. */
async function storeSource(
  path: string | undefined,
  options: LoadOptions,
  source: Record<string, string | undefined>,
): Promise<Source> {
  const { model, env } = openManifest(path, options, source)
  const environment = env.name
  const context = contextFor(env, source)
  const providers = options.providers ?? (await installedProviders(model, env))
  return {
    environment,
    useStores: true,
    read: async keys => {
      const result = await resolveEnvironment(model, env, providers, context, keys ? { keys } : {})
      const problems = result.keys
        .filter(k => k.status === 'error')
        .map(k => ({ key: k.key.name, kind: k.key.kind, message: k.error?.message ?? 'no value' }))
      if (problems.length > 0) throw new TillStoreError(problems, environment)
      return {
        // Also the values with a bad type: `checkEnv` reports them. `envVars` leaves them out.
        raw: Object.fromEntries(result.keys.map(k => [k.key.name, k.raw])),
        versions: new Map(result.keys.map(k => [k.key.name, k.version])),
      }
    },
    versionsOnly: async () => {
      const result = await resolveEnvironment(model, env, providers, context, {
        describeOnly: true,
      })
      return new Map(result.keys.map(k => [k.key.name, k.version]))
    },
  }
}

/** The reader of the env vars, as under `till run`. */
function envSource(
  path: string | undefined,
  options: LoadOptions,
  source: Record<string, string | undefined>,
): Source {
  return {
    environment: options.env ?? source.TILL_ENV ?? firstLocal(path) ?? 'development',
    useStores: false,
    read: async () => ({ raw: { ...source }, versions: new Map() }),
    versionsOnly: undefined,
  }
}

// A value raw again, for a partial read: the typed values of the keys that were not read.
const rawOf = (s: State): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const name of s.manifest.names) {
    const value = s.values[name]
    if (value === undefined) continue
    const { type } = s.manifest.keys[name]!
    const json = type.toJson(value)
    out[name] = typeof json === 'string' && type.name !== 'json' ? json : JSON.stringify(json)
  }
  return out
}

/** Whether a key has a new version (stores) or a new value (env vars). */
function hasChanged(
  session: Session,
  key: string,
  fresh: Record<string, unknown>,
  next: Reading,
): boolean {
  if (session.source.useStores) return next.versions.get(key) !== session.versions.get(key)
  return !same(fresh[key], session.state.values[key])
}

/** Puts the changed values in the state, and gives the changes. */
function takeChanges(
  session: Session,
  wanted: string[],
  fresh: Record<string, unknown>,
  next: Reading,
): KeyChange[] {
  const { state, manifest } = session
  const changes: KeyChange[] = []
  for (const key of wanted) {
    if (!hasChanged(session, key, fresh, next)) continue
    state.values[key] = fresh[key]
    changes.push({ key, kind: manifest.keys[key]!.kind, version: next.versions.get(key) })
  }
  return changes
}

/** Reads the keys again, keeps the changed values and calls the listeners. */
async function refreshSession(session: Session, keys?: string[]): Promise<KeyChange[]> {
  const { manifest, state, source, versions } = session
  const wanted = keys?.filter(k => manifest.keys[k]) ?? [...manifest.names]
  if (wanted.length === 0) return []
  const next = await source.read(source.useStores ? wanted : undefined)
  const fresh = checkEnv(
    manifest,
    { ...rawOf(state), ...next.raw },
    { environment: source.environment, hint: session.hint },
  ) as Record<string, unknown>
  const changes = takeChanges(session, wanted, fresh, next)
  for (const [key, version] of next.versions) versions.set(key, version)
  if (changes.length > 0) for (const listener of session.listeners) listener(changes)
  return changes
}

/** Whether a notice is for this environment, names a key of the manifest and has a new version. */
function isNewNotice(session: Session, notice: ReturnType<typeof parseNotice>): boolean {
  if (!notice || notice.environment !== session.source.environment) return false
  if (!session.manifest.keys[notice.key]) return false
  return !(session.source.useStores && session.versions.get(notice.key) === notice.version)
}

function controlsOf(session: Session): TillControls {
  return {
    environment: session.source.environment,
    source: session.source.useStores ? 'stores' : 'env',
    on(_event, listener) {
      session.listeners.add(listener)
      return () => session.listeners.delete(listener)
    },
    refresh: keys => refreshSession(session, keys),
    async applyNotice(message) {
      const notice = parseNotice(message)
      return isNewNotice(session, notice) ? refreshSession(session, [notice!.key]) : []
    },
    close() {
      session.closed = true
      if (session.timer) clearTimeout(session.timer)
    },
  }
}

/** Reads the versions at an interval, and reads a changed key again. */
function startWatch(session: Session, watch: NonNullable<LoadOptions['watch']>): void {
  const versionsOnly = session.source.versionsOnly
  if (!versionsOnly) return
  const interval = typeof watch === 'object' && watch.interval ? watch.interval : 60_000
  // A store that does not answer: keep the old values, and try at the next tick.
  const ignore = () => undefined
  const read = async (keys: string[]) => {
    if (keys.length === 0) return
    try {
      await refreshSession(session, keys)
    } catch {
      // One key that fails must not stop the others, so read each key alone.
      if (keys.length > 1)
        for (const key of keys) await refreshSession(session, [key]).catch(ignore)
    }
  }
  const tick = async () => {
    const now = await versionsOnly().catch(ignore)
    const changed = [...(now ?? [])].filter(([k, v]) => session.versions.get(k) !== v)
    await read(changed.filter(([, v]) => v !== undefined).map(([k]) => k))
    // A key with no version can fail again, so it is not in one read with the changed keys.
    await read(changed.filter(([, v]) => v === undefined).map(([k]) => k))
    if (!session.closed) session.timer = setTimeout(tick, interval).unref()
  }
  session.timer = setTimeout(tick, interval).unref()
}

const hintOf = ({ useStores, environment }: Source) =>
  useStores
    ? `Run \`till check -e ${environment}\`.`
    : 'Run the app under `till run`, or set the env vars.'

/** Reads and checks all the keys one time, and logs the boot line. */
async function openSession(
  manifest: TypedManifest,
  source: Source,
  options: LoadOptions,
): Promise<Session> {
  const { environment } = source
  const hint = hintOf(source)
  const first = await source.read()
  const values = checkEnv(manifest, first.raw, { environment, hint }) as Record<string, unknown>
  const count = Object.values(values).filter(v => v !== undefined).length
  options.log?.(bootLine(count, environment, source.useStores ? 'from the stores' : 'in the env'))
  return {
    manifest,
    state: { manifest, values },
    source,
    hint,
    versions: first.versions,
    listeners: new Set(),
    closed: false,
  }
}

/** Whether `load` reads the stores: in `auto` mode, only when no `till run` set the env vars. */
function readsStores(
  mode: NonNullable<LoadOptions['mode']>,
  env: Record<string, string | undefined>,
  path: string | undefined,
): boolean {
  if (mode !== 'auto') return mode === 'stores'
  return env.TILL_RUN !== '1' && path !== undefined && existsSync(path)
}

/**
 * Loads the typed env. It throws {@link TillMissingKeysError} if a key is missing or has a bad
 * type, and {@link TillStoreError} if a store cannot give a value. Neither shows a value.
 */
export async function load<M extends TypedManifest>(
  manifest: M,
  options: LoadOptions = {},
): Promise<TillEnv<M>> {
  const env = options.source ?? process.env
  const path = findManifest(options.cwd ?? process.cwd(), options.manifestPath ?? env.TILL_MANIFEST)
  const source = readsStores(options.mode ?? 'auto', env, path)
    ? await storeSource(path, options, env)
    : envSource(path, options, env)
  const session = await openSession(manifest, source, options)
  if (options.watch) startWatch(session, options.watch)
  return envObject(session.state, controlsOf(session)) as TillEnv<M>
}

/** The first local environment of till.yml, as the CLI chooses it, if the file is there. */
function firstLocal(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined
  const parsed = parseManifest(readFileSync(path, 'utf8'))
  if (!parsed.ok) return undefined
  const chosen = chooseEnvironment(parsed.manifest, undefined, undefined)
  return chosen.ok ? chosen.environment.name : undefined
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

function envObject(state: State, controls: TillControls): object {
  const env = Object.create(null) as Record<string | symbol, unknown>
  for (const name of state.manifest.names)
    Object.defineProperty(env, name, { enumerable: true, get: () => state.values[name] })
  for (const [name, value] of Object.entries(controls))
    Object.defineProperty(env, name, { value, enumerable: false })
  Object.defineProperty(env, INTERNAL, { value: state, enumerable: false })
  // No value in a log line or a crash report.
  Object.defineProperty(env, Symbol.for('nodejs.util.inspect.custom'), {
    value: () => `TillEnv(${controls.environment}, ${state.manifest.names.length} keys)`,
    enumerable: false,
  })
  Object.defineProperty(env, 'toJSON', {
    value: () => ({ environment: controls.environment, keys: [...state.manifest.names] }),
    enumerable: false,
  })
  return Object.freeze(env)
}

function stateOf(env: object): State {
  const state = (env as Record<symbol, State | undefined>)[INTERNAL]
  if (!state) throw new TypeError('Till: give the env that load() returns')
  return state
}

/** The public keys of the env, as JSON values. No secret or server key. */
export function publicValues(env: object): Record<string, Json> {
  const state = stateOf(env)
  return publicConfig(state.manifest, state.values)
}

/** The JSON of the public config, safe inside a `<script>` element. */
export function tillPublicJson(env: object): string {
  return safeJson(publicValues(env))
}

/**
 * Fills the empty `<script type="application/json" id="till-public">` of index.html with the
 * public keys (inject mode).
 */
export function injectPublic(html: string, env: object): string {
  return injectPublicHtml(html, publicValues(env))
}

const TAG = /<script\b[^>]*\bid=["']till-public["']/i

/** Whether a page has the till-public tag. */
export const hasPublicTag = (html: string) => TAG.test(html)

/** Fills the tag in a fetch Response with an HTML body (Hono, React Router, a Worker in Node). */
export async function injectPublicResponse(response: Response, env: object): Promise<Response> {
  if (!response.body || !/text\/html/i.test(response.headers.get('content-type') ?? ''))
    return response
  const html = await response.text()
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(hasPublicTag(html) ? injectPublic(html, env) : html, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
