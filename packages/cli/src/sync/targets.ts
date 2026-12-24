// The deploy targets of `till sync` (SPEC section 11). Each adapter reads the names of the
// variables and the TILL_SYNC record, and writes the changes. Sync compares versions, never
// values: no adapter reads a value back, except the record.
import type { Kind } from '@till-ts/core'
import type { TargetModel } from '@till-ts/core/manifest'

export interface SyncRecord {
  v: 1
  env: string
  keys: Record<string, string>
}

export interface TargetState {
  names: Set<string>
  /** The record that the last sync wrote, if the target can give it back. */
  record: SyncRecord | null
}

export interface DesiredValue {
  key: string
  kind: Kind
  value: string
  version: string
}

/**
 * How sync reads and writes a target. `apply` writes the values, then removes, and writes the
 * record last. If a step fails, the old record stays, and the next sync does the work again.
 */
export interface TargetAdapter {
  /** Whether the target gives the TILL_SYNC record back. If not, sync uses a marker name. */
  readonly readsRecord: boolean
  read(): Promise<TargetState>
  apply(
    set: DesiredValue[],
    remove: string[],
    record: SyncRecord,
    marker: { add?: string; remove: string[] },
  ): Promise<void>
}

export const RECORD = 'TILL_SYNC'

export class TargetError extends Error {
  override name = 'TargetError'
}

interface AdapterOptions {
  target: TargetModel
  /** The value of the target's `environments` map for this manifest environment. */
  where: string
  token: string
  fetch: typeof fetch
  /** Seals a secret for GitHub (libsodium sealed box). */
  seal?: (value: string, publicKey: string) => Promise<string>
}

async function readJson(response: Response, what: string): Promise<unknown> {
  const text = await response.text()
  try {
    return text ? JSON.parse(text) : undefined
  } catch {
    // The error of the parser shows a part of the text, and some answers hold values.
    throw new TargetError(`${what}: the API gave an answer that is not JSON`)
  }
}

async function call(
  http: typeof fetch,
  url: string,
  init: RequestInit & { what: string },
): Promise<unknown> {
  const response = await http(url, init)
  if (!response.ok) throw new TargetError(`${init.what}: the API answered ${response.status}`)
  return readJson(response, init.what)
}

const parseRecord = (text: string | undefined): SyncRecord | null => {
  if (!text) return null
  try {
    const record = JSON.parse(text) as SyncRecord
    return record?.v === 1 && typeof record.keys === 'object' ? record : null
  } catch {
    return null
  }
}

const json = (body: unknown) => JSON.stringify(body)

function vercel({ target, where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const team = target.options.team ? `teamId=${encodeURIComponent(target.options.team)}&` : ''
  const base = `https://api.vercel.com`
  const project = encodeURIComponent(target.options.project!)
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  type Env = { id: string; key: string; value?: string; target?: string[] }
  const list = async () =>
    (
      (await call(http, `${base}/v9/projects/${project}/env?${team}decrypt=true`, {
        headers,
        what: 'Vercel: list env vars',
      })) as { envs: Env[] }
    ).envs.filter(e => e.target?.includes(where))
  /** Writes the variables. The API can answer 201 and refuse some of them. */
  const write = async (vars: { key: string; value: string; type: string }[]) => {
    const what = 'Vercel: write env vars'
    const result = (await call(http, `${base}/v10/projects/${project}/env?${team}upsert=true`, {
      method: 'POST',
      headers,
      body: json(vars.map(v => ({ ...v, target: [where] }))),
      what,
    })) as { failed?: unknown[] } | undefined
    const refused = result?.failed?.length ?? 0
    if (refused > 0) throw new TargetError(`${what}: the API refused ${refused} of ${vars.length}`)
  }
  return {
    readsRecord: true,
    async read() {
      const envs = await list()
      return {
        names: new Set(envs.map(e => e.key)),
        record: parseRecord(envs.find(e => e.key === RECORD)?.value),
      }
    },
    async apply(set, remove, record) {
      if (set.length > 0)
        await write(
          set.map(d => ({
            key: d.key,
            value: d.value,
            type: d.kind === 'secret' && where !== 'development' ? 'sensitive' : 'encrypted',
          })),
        )
      if (remove.length > 0)
        for (const env of await list())
          if (remove.includes(env.key))
            await call(
              http,
              `${base}/v9/projects/${project}/env/${env.id}?${team.replace(/&$/, '')}`,
              { method: 'DELETE', headers, what: `Vercel: remove ${env.key}` },
            )
      await write([{ key: RECORD, value: json(record), type: 'plain' }])
    },
  }
}

function netlify({ target, where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const base = `https://api.netlify.com/api/v1/accounts/${encodeURIComponent(target.options.account!)}/env`
  const site = `site_id=${encodeURIComponent(target.options.site!)}`
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  type Env = { key: string; values: { id?: string; value: string; context: string }[] }
  const list = async () =>
    (await call(http, `${base}?${site}`, { headers, what: 'Netlify: list env vars' })) as Env[]
  const valueFor = (env: Env) =>
    env.values.find(v => v.context === where) ?? env.values.find(v => v.context === 'all')
  const write = async (vars: [string, string][], existing: Map<string, Env>) => {
    const fresh = vars.filter(([key]) => !existing.has(key))
    if (fresh.length > 0)
      await call(http, `${base}?${site}`, {
        method: 'POST',
        headers,
        body: json(fresh.map(([key, value]) => ({ key, values: [{ value, context: where }] }))),
        what: 'Netlify: create env vars',
      })
    for (const [key, value] of vars.filter(([key]) => existing.has(key)))
      await call(http, `${base}/${encodeURIComponent(key)}?${site}`, {
        method: 'PATCH',
        headers,
        body: json({ context: where, value }),
        what: `Netlify: write ${key}`,
      })
  }
  return {
    readsRecord: true,
    async read() {
      const envs = (await list()).filter(e => valueFor(e))
      return {
        names: new Set(envs.map(e => e.key)),
        record: parseRecord(
          envs.find(e => e.key === RECORD) && valueFor(envs.find(e => e.key === RECORD)!)?.value,
        ),
      }
    },
    async apply(set, remove, record) {
      const existing = new Map((await list()).map(e => [e.key, e]))
      await write(
        set.map(d => [d.key, d.value]),
        existing,
      )
      for (const key of remove) {
        // The value of all contexts is not from sync, which writes one context.
        const id = existing.get(key)?.values.find(v => v.context === where)?.id
        if (id)
          await call(http, `${base}/${encodeURIComponent(key)}/value/${id}?${site}`, {
            method: 'DELETE',
            headers,
            what: `Netlify: remove ${key}`,
          })
      }
      await write([[RECORD, json(record)]], existing)
    },
  }
}

function heroku({ where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const url = `https://api.heroku.com/apps/${encodeURIComponent(where)}/config-vars`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.heroku+json; version=3',
    'Content-Type': 'application/json',
  }
  return {
    readsRecord: true,
    async read() {
      const vars = (await call(http, url, { headers, what: 'Heroku: read config vars' })) as Record<
        string,
        string
      >
      return { names: new Set(Object.keys(vars)), record: parseRecord(vars[RECORD]) }
    },
    async apply(set, remove, record) {
      const body: Record<string, string | null> = { [RECORD]: json(record) }
      for (const d of set) body[d.key] = d.value
      for (const key of remove) body[key] = null
      await call(http, url, {
        method: 'PATCH',
        headers,
        body: json(body),
        what: 'Heroku: write config vars',
      })
    },
  }
}

function render({ where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const base = `https://api.render.com/v1/services/${encodeURIComponent(where)}/env-vars`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
  const write = (key: string, value: string) =>
    call(http, `${base}/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers,
      body: json({ value }),
      what: `Render: write ${key}`,
    })
  return {
    readsRecord: true,
    async read() {
      const vars = new Map<string, string>()
      let cursor: string | undefined
      for (;;) {
        const page = (await call(
          http,
          `${base}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          { headers, what: 'Render: list env vars' },
        )) as {
          envVar: { key: string; value: string }
          cursor: string
        }[]
        for (const item of page) vars.set(item.envVar.key, item.envVar.value)
        if (page.length < 100) break
        cursor = page[page.length - 1]!.cursor
      }
      return { names: new Set(vars.keys()), record: parseRecord(vars.get(RECORD)) }
    },
    async apply(set, remove, record) {
      for (const d of set) await write(d.key, d.value)
      for (const key of remove)
        await call(http, `${base}/${encodeURIComponent(key)}`, {
          method: 'DELETE',
          headers,
          what: `Render: remove ${key}`,
        })
      await write(RECORD, json(record))
    },
  }
}

function fly({ where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const gql = async (query: string, variables: Record<string, unknown>, what: string) => {
    const result = (await call(http, 'https://api.fly.io/graphql', {
      method: 'POST',
      headers,
      body: json({ query, variables }),
      what,
    })) as {
      data?: unknown
      errors?: unknown[]
    }
    if (result.errors?.length)
      throw new TargetError(`${what}: the API gave ${result.errors.length} errors`)
    return result.data
  }
  return {
    readsRecord: false,
    async read() {
      const data = (await gql(
        'query($app: String!) { app(name: $app) { secrets { name } } }',
        { app: where },
        'Fly: list secrets',
      )) as {
        app: { secrets: { name: string }[] }
      }
      return { names: new Set(data.app.secrets.map(s => s.name)), record: null }
    },
    async apply(set, remove, _record, marker) {
      const secrets = set.map(d => ({ key: d.key, value: d.value }))
      if (marker.add) secrets.push({ key: marker.add, value: '1' })
      if (secrets.length > 0)
        await gql(
          'mutation($input: SetSecretsInput!) { setSecrets(input: $input) { release { id } } }',
          { input: { appId: where, secrets, replaceAll: false } },
          'Fly: set secrets',
        )
      const keys = [...remove, ...marker.remove]
      if (keys.length > 0)
        await gql(
          'mutation($input: UnsetSecretsInput!) { unsetSecrets(input: $input) { release { id } } }',
          { input: { appId: where, keys } },
          'Fly: unset secrets',
        )
    },
  }
}

function github({ target, where, token, fetch: http, seal }: AdapterOptions): TargetAdapter {
  const repo = target.options.repo!
  const scope =
    where === 'repo'
      ? `https://api.github.com/repos/${repo}`
      : `https://api.github.com/repos/${repo}/environments/${encodeURIComponent(where)}`
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  }
  const secretsBase = `${scope}/${where === 'repo' ? 'actions/' : ''}secrets`
  const variablesBase = `${scope}/${where === 'repo' ? 'actions/' : ''}variables`
  return {
    readsRecord: true,
    async read() {
      const names = new Set<string>()
      for (let page = 1; ; page++) {
        const result = (await call(http, `${secretsBase}?per_page=100&page=${page}`, {
          headers,
          what: 'GitHub: list secrets',
        })) as { secrets: { name: string }[] }
        for (const s of result.secrets) names.add(s.name)
        if (result.secrets.length < 100) break
      }
      const what = 'GitHub: read the TILL_SYNC variable'
      const response = await http(`${variablesBase}/${RECORD}`, { headers })
      const record = response.ok
        ? parseRecord(((await readJson(response, what)) as { value?: string }).value)
        : null
      if (record) names.add(RECORD)
      return { names, record }
    },
    async apply(set, remove, record) {
      if (set.length > 0) {
        if (!seal) throw new TargetError('GitHub: no sealer for secrets')
        const key = (await call(http, `${secretsBase}/public-key`, {
          headers,
          what: 'GitHub: read the public key',
        })) as { key_id: string; key: string }
        for (const d of set)
          await call(http, `${secretsBase}/${d.key}`, {
            method: 'PUT',
            headers,
            body: json({ encrypted_value: await seal(d.value, key.key), key_id: key.key_id }),
            what: `GitHub: write ${d.key}`,
          })
      }
      for (const name of remove)
        await call(http, `${secretsBase}/${name}`, {
          method: 'DELETE',
          headers,
          what: `GitHub: remove ${name}`,
        })
      const body = json({ name: RECORD, value: json(record) })
      const update = await http(`${variablesBase}/${RECORD}`, { method: 'PATCH', headers, body })
      if (update.status === 404)
        await call(http, variablesBase, {
          method: 'POST',
          headers,
          body,
          what: 'GitHub: write the TILL_SYNC variable',
        })
      else if (!update.ok)
        throw new TargetError(
          `GitHub: write the TILL_SYNC variable: the API answered ${update.status}`,
        )
    },
  }
}

function cloudflare({ target, where, token, fetch: http }: AdapterOptions): TargetAdapter {
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(target.options.account!)}/workers/scripts/${encodeURIComponent(where)}/secrets`
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  return {
    readsRecord: false,
    async read() {
      const result = (await call(http, base, { headers, what: 'Cloudflare: list secrets' })) as {
        result: { name: string }[]
      }
      return { names: new Set(result.result.map(s => s.name)), record: null }
    },
    async apply(set, remove, _record, marker) {
      const puts = set.map(d => ({ name: d.key, text: d.value }))
      if (marker.add) puts.push({ name: marker.add, text: '1' })
      for (const p of puts)
        await call(http, base, {
          method: 'PUT',
          headers,
          body: json({ ...p, type: 'secret_text' }),
          what: `Cloudflare: write ${p.name}`,
        })
      for (const name of [...remove, ...marker.remove])
        await call(http, `${base}/${encodeURIComponent(name)}`, {
          method: 'DELETE',
          headers,
          what: `Cloudflare: remove ${name}`,
        })
    },
  }
}

export const ADAPTERS: Record<TargetModel['type'], (options: AdapterOptions) => TargetAdapter> = {
  vercel,
  netlify,
  heroku,
  render,
  fly,
  github,
  cloudflare,
}

export function adapterFor(options: AdapterOptions): TargetAdapter {
  return ADAPTERS[options.target.type](options)
}
