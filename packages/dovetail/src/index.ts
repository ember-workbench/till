// Live updates through Dovetail (ADR-0002, SPEC section 12). The watcher reads versions only.
// When a key changes, it publishes the public values to the room `till/<env>` and a notice to
// `till/<env>/servers`. A message never holds a `secret` or `server` value: each publisher
// checks this before it sends.
import type { Json, Kind, Provider, ProviderContext } from '@till-ts/core'
import type {
  EnvironmentModel,
  ManifestModel,
  Providers,
  ResolveResult,
} from '@till-ts/core/manifest'
import { resolveEnvironment, shortHash } from '@till-ts/core/manifest'

export const configRoom = (environment: string) => `till/${environment}`
export const noticeRoom = (environment: string) => `till/${environment}/servers`

export interface TillConfigDocument {
  data: {
    type: 'till-config'
    id: string
    attributes: { values: Record<string, Json>; version: string }
  }
}

export interface TillNoticeDocument {
  data: {
    type: 'till-notice'
    id: string
    attributes: { key: string; kind: Kind; environment: string; version: string; changedAt: string }
  }
}

export type TillDocument = TillConfigDocument | TillNoticeDocument

/** The version of the public config: a hash of the versions of the public keys. */
export async function configVersion(versions: Record<string, string>): Promise<string> {
  return shortHash(JSON.stringify(Object.entries(versions)), 16)
}

export function configDocument(
  environment: string,
  values: Record<string, Json>,
  version: string,
): TillConfigDocument {
  return { data: { type: 'till-config', id: environment, attributes: { values, version } } }
}

export function noticeDocument(
  notice: { key: string; kind: Kind; environment: string; version: string; changedAt: string },
  id: string = crypto.randomUUID(),
): TillNoticeDocument {
  return { data: { type: 'till-notice', id, attributes: notice } }
}

/** An error for a message that would send a value that is not public. Nothing is sent. */
export class TillLeakError extends Error {
  override name = 'TillLeakError'
}

const NOTICE_FIELDS = ['key', 'kind', 'environment', 'version', 'changedAt']

/**
 * Checks a message before it goes on a room: a config holds only public keys of the manifest,
 * and a notice holds no value at all.
 */
export function assertSafe(document: TillDocument, publicKeys: ReadonlySet<string>): void {
  const { data } = document
  if (data.type === 'till-config') {
    for (const key of Object.keys(data.attributes.values))
      if (!publicKeys.has(key))
        throw new TillLeakError(
          `${key} is not a public key: it cannot go in the till-config document`,
        )
    return
  }
  if (data.type === 'till-notice') {
    const extra = Object.keys(data.attributes).filter(k => !NOTICE_FIELDS.includes(k))
    if (extra.length > 0) throw new TillLeakError(`a notice holds only ${NOTICE_FIELDS.join(', ')}`)
    return
  }
  throw new TillLeakError('unknown document type')
}

/** Where the watcher sends the messages. */
export interface LivePublisher {
  publishConfig(environment: string, document: TillConfigDocument): Promise<void>
  publishNotice(environment: string, document: TillNoticeDocument): Promise<void>
}

export class PublishError extends Error {
  override name = 'PublishError'
}

/**
 * The publisher for a Dovetail server (the handler below, mounted in `@dovetail-ts/server`) and
 * for the `till-rails` endpoint: an HTTP POST of `{ room, document }` with a bearer token.
 */
export function httpPublisher(options: {
  url: string
  token?: string
  fetch?: typeof fetch
}): LivePublisher {
  const http = options.fetch ?? fetch
  const endpoint = `${options.url.replace(/^ws/, 'http').replace(/\/+$/, '')}/till/publish`
  const send = async (room: string, document: TillDocument) => {
    const response = await http(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: JSON.stringify({ room, document }),
    })
    if (!response.ok)
      throw new PublishError(`the live server answered ${response.status} for ${room}`)
  }
  return {
    publishConfig: (env, doc) => send(configRoom(env), doc),
    publishNotice: (env, doc) => send(noticeRoom(env), doc),
  }
}

/**
 * The publisher for a hosted store feed (ADR-0003): rows in `till_public_config` and
 * `till_notice`, through PostgREST (Supabase, or the Neon Data API). Realtime sends each change
 * to the subscribers.
 */
export function postgrestPublisher(options: {
  url: string
  token: string
  flavor: 'supabase' | 'neon'
  fetch?: typeof fetch
}): LivePublisher {
  const http = options.fetch ?? fetch
  const base = options.url.replace(/\/+$/, '')
  const rest = options.flavor === 'supabase' ? `${base}/rest/v1` : base
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${options.token}`,
    ...(options.flavor === 'supabase' ? { apikey: options.token } : {}),
  }
  const post = async (table: string, row: unknown, upsert: boolean) => {
    const response = await http(`${rest}/${table}`, {
      method: 'POST',
      headers: {
        ...headers,
        Prefer: upsert ? 'resolution=merge-duplicates,return=minimal' : 'return=minimal',
      },
      body: JSON.stringify(row),
    })
    if (!response.ok)
      throw new PublishError(`${options.flavor} answered ${response.status} for ${table}`)
  }
  return {
    publishConfig: (environment, doc) =>
      post(
        'till_public_config',
        {
          environment,
          values: doc.data.attributes.values,
          version: doc.data.attributes.version,
          updated_at: new Date().toISOString(),
        },
        true,
      ),
    publishNotice: (environment, doc) =>
      post(
        'till_notice',
        {
          id: doc.data.id,
          environment,
          key: doc.data.attributes.key,
          kind: doc.data.attributes.kind,
          version: doc.data.attributes.version,
          changed_at: doc.data.attributes.changedAt,
        },
        false,
      ),
  }
}

/** The publisher for the `live` section of till.yml. */
export function createPublisher(
  live: NonNullable<ManifestModel['live']>,
  token: string | undefined,
  http: typeof fetch = fetch,
): LivePublisher {
  if (live.publish === 'supabase' || live.publish === 'neon') {
    if (!token) throw new PublishError(`the ${live.publish} publisher needs live.token`)
    return postgrestPublisher({ url: live.url, token, flavor: live.publish, fetch: http })
  }
  return httpPublisher({ url: live.url, ...(token ? { token } : {}), fetch: http })
}

/**
 * The server side of the HTTP publisher, for `@dovetail-ts/server` (as a route) or any server
 * with the Fetch API: it checks the token and the message, then broadcasts it on the room.
 */
export function tillPublishHandler(options: {
  token: string
  broadcast: (room: string, document: TillDocument) => Promise<void> | void
}): (request: Request) => Promise<Response> {
  return async request => {
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
    if (request.headers.get('authorization') !== `Bearer ${options.token}`)
      return new Response('unauthorized', { status: 401 })
    const message = await readMessage(request)
    if (!message) return new Response('bad request', { status: 400 })
    await options.broadcast(message.room, message.doc)
    return new Response(null, { status: 204 })
  }
}

/** The room and the checked document of a publish request, or `null` for a bad request. */
async function readMessage(request: Request): Promise<{ room: string; doc: TillDocument } | null> {
  let body: { room?: unknown; document?: TillDocument }
  try {
    body = (await request.json()) as typeof body
  } catch {
    return null
  }
  const room = typeof body.room === 'string' ? body.room : ''
  const doc = body.document
  if (!doc || !roomMatchesType(room, doc.data?.type)) return null
  if (doc.data.type === 'till-notice' && !isSafe(doc)) return null
  return { room, doc }
}

/** A config goes to a config room, and a notice goes to a servers room. */
function roomMatchesType(room: string, type: string | undefined): boolean {
  if (type === 'till-config') return /^till\/[a-z][a-z0-9_-]*$/.test(room)
  if (type === 'till-notice') return /^till\/[a-z][a-z0-9_-]*\/servers$/.test(room)
  return false
}

function isSafe(doc: TillDocument): boolean {
  try {
    assertSafe(doc, new Set())
    return true
  } catch {
    return false
  }
}

/** A notice from the room, checked, or `null` for anything else. */
export function parseNotice(message: unknown): TillNoticeDocument['data']['attributes'] | null {
  const data = (message as TillNoticeDocument | undefined)?.data
  if (data?.type !== 'till-notice') return null
  const a = data.attributes
  if (
    typeof a?.key !== 'string' ||
    typeof a.version !== 'string' ||
    typeof a.environment !== 'string'
  )
    return null
  return a
}

/** The public values of a config document from the room, or `null`. */
export function parseConfig(message: unknown): TillConfigDocument['data']['attributes'] | null {
  const data = (message as TillConfigDocument | undefined)?.data
  if (data?.type !== 'till-config' || typeof data.attributes?.values !== 'object') return null
  return data.attributes
}

export interface KeyChange {
  key: string
  kind: Kind
  from: string | undefined
  to: string
}

export interface WatcherOptions {
  manifest: ManifestModel
  environment: EnvironmentModel
  providers: Providers
  context: ProviderContext
  publisher?: LivePublisher
  /** Runs after the messages of a change are sent: for `sync_on_change` and logs. */
  onChange?: (changes: KeyChange[]) => Promise<void> | void
  onError?: (error: unknown) => void
  now?: () => Date
}

/**
 * The watcher of `till watch`. `poll()` reads the versions (no values) and, for each change,
 * publishes. The first poll records the versions and publishes the public config one time.
 */
export function createWatcher(options: WatcherOptions) {
  const { manifest, environment, providers, context } = options
  const now = options.now ?? (() => new Date())
  const publicKeys = manifest.keys.filter(k => k.kind === 'public').map(k => k.name)
  const publicSet = new Set(publicKeys)
  let versions: Map<string, string> | undefined

  async function publishConfig(): Promise<ResolveResult> {
    const result = await resolveEnvironment(manifest, environment, providers, context, {
      keys: publicKeys,
    })
    const values: Record<string, Json> = {}
    const publicVersions: Record<string, string> = {}
    for (const r of result.keys) {
      if (r.status !== 'ok') continue
      values[r.key.name] = r.value as Json
      publicVersions[r.key.name] = r.version ?? ''
    }
    const doc = configDocument(environment.name, values, await configVersion(publicVersions))
    assertSafe(doc, publicSet)
    await options.publisher?.publishConfig(environment.name, doc)
    return result
  }

  function diff(next: Map<string, string>): KeyChange[] {
    const changes: KeyChange[] = []
    for (const [key, version] of next) {
      const before = versions!.get(key)
      if (before === version) continue
      const kind = manifest.keys.find(k => k.name === key)!.kind
      changes.push({ key, kind, from: before, to: version })
    }
    return changes
  }

  async function publishNotices(changes: KeyChange[]): Promise<void> {
    for (const change of changes) {
      const doc = noticeDocument({
        key: change.key,
        kind: change.kind,
        environment: environment.name,
        version: change.to,
        changedAt: now().toISOString(),
      })
      assertSafe(doc, publicSet)
      await options.publisher?.publishNotice(environment.name, doc)
    }
  }

  async function poll(): Promise<KeyChange[]> {
    const described = await resolveEnvironment(manifest, environment, providers, context, {
      describeOnly: true,
    })
    const next = new Map<string, string>()
    for (const r of described.keys) if (r.version) next.set(r.key.name, r.version)
    const first = versions === undefined
    const changes = first ? [] : diff(next)
    versions = next
    if (first || changes.some(c => c.kind === 'public')) await publishConfig()
    await publishNotices(changes)
    if (changes.length > 0) await options.onChange?.(changes)
    return changes
  }

  return { poll, publishConfig, versions: () => new Map(versions ?? []) }
}

/** The providers type, again, for hosts that only import this package. */
export type { Provider, Providers }
