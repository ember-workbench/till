import { describe, expect, it } from 'vitest'

import type { TargetModel } from '@till-ts/core/manifest'

import { ADAPTERS } from '../src/index.js'

interface Call {
  method: string
  url: string
  body?: unknown
}
type Reply = { status?: number; body?: unknown } | undefined

/** An adapter with a fake API. `reply` gives the answer of a call; the default is 200 with `{}`. */
function adapter(
  type: TargetModel['type'],
  options: Record<string, string>,
  reply: (call: Call, calls: Call[]) => Reply = () => undefined,
  where = 'production',
) {
  const calls: Call[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(url) }
    if (init?.body) call.body = JSON.parse(String(init.body))
    calls.push(call)
    const { status = 200, body = {} } = reply(call, calls) ?? {}
    return new Response(status === 204 ? null : JSON.stringify(body), { status })
  }) as typeof globalThis.fetch
  const target = { name: 't', type, token: 'env:T', environments: {}, kinds: [], options }
  const seal = async (value: string, key: string) => `sealed(${value},${key})`
  return { calls, api: ADAPTERS[type]({ target, where, token: 'tok', fetch, seal }) }
}

const set = [
  { key: 'A', kind: 'secret' as const, value: 'a1', version: 'v1' },
  { key: 'B', kind: 'public' as const, value: 'b1', version: 'v1' },
]
const record = { v: 1 as const, env: 'production', keys: { A: 'v1', B: 'v1' } }
const text = JSON.stringify(record)
const lines = (calls: Call[]) => calls.map(c => `${c.method} ${c.url}`)

describe('the Vercel target', () => {
  const V = 'https://api.vercel.com'
  const envs = [
    { id: '1', key: 'OLD', target: ['production'] },
    { id: '2', key: 'OLD', target: ['preview'] },
    { id: '3', key: 'TILL_SYNC', value: text, target: ['production'] },
  ]
  const options = { project: 'my app', team: 'tm' }

  it('reads the names and the record of one environment', async () => {
    const { api, calls } = adapter('vercel', options, () => ({ body: { envs } }))
    expect(await api.read()).toEqual({ names: new Set(['OLD', 'TILL_SYNC']), record })
    expect(lines(calls)).toEqual([`GET ${V}/v9/projects/my%20app/env?teamId=tm&decrypt=true`])
  })

  it('makes a secret sensitive, but not in development', async () => {
    const types = async (where: string) => {
      const { api, calls } = adapter('vercel', { project: 'p' }, undefined, where)
      await api.apply(set, [], record, { remove: [] })
      return calls.flatMap(c => c.body as { key: string; type: string }[]).map(b => [b.key, b.type])
    }
    expect(await types('production')).toEqual([
      ['A', 'sensitive'],
      ['B', 'encrypted'],
      ['TILL_SYNC', 'plain'],
    ])
    expect((await types('development'))[0]).toEqual(['A', 'encrypted'])
  })
})

describe('the order of the writes', () => {
  const order = (type: TargetModel['type'], options: Record<string, string>, list: unknown) => {
    const { api, calls } = adapter(type, options, c =>
      c.method === 'GET' ? { body: list } : undefined,
    )
    const names = () =>
      calls
        .filter(c => c.method !== 'GET')
        .map(c =>
          c.method === 'DELETE'
            ? 'remove'
            : JSON.stringify(c).includes('TILL_SYNC')
              ? 'record'
              : 'write',
        )
    return { run: () => api.apply(set, ['OLD'], record, { remove: [] }), names }
  }
  const old = { key: 'OLD', values: [{ id: 'i', value: 'x', context: 'production' }] }

  it.each([
    ['vercel', { project: 'p' }, { envs: [{ id: '1', key: 'OLD', target: ['production'] }] }, 1],
    ['netlify', { account: 'a', site: 's' }, [old], 1],
    ['render', {}, [], 2],
  ] as const)('%s gets the record last', async (type, options, list, writes) => {
    const { run, names } = order(type, options, list)
    await run()
    expect(names()).toEqual([...Array(writes).fill('write'), 'remove', 'record'])
  })
})

describe('the Vercel answer to a write', () => {
  it('stops before the record when the API refused a variable', async () => {
    const failed = [{ error: { code: 'x', key: 'A', value: 'a1' } }]
    const { api, calls } = adapter('vercel', { project: 'p' }, () => ({
      body: { created: [], failed },
    }))
    await expect(api.apply(set, [], record, { remove: [] })).rejects.toThrow(
      /^Vercel: write env vars: the API refused 1 of 2$/,
    )
    expect(JSON.stringify(calls)).not.toContain('TILL_SYNC')
  })
})

describe('the Netlify target', () => {
  const N = 'https://api.netlify.com/api/v1/accounts/acme/env'
  const options = { account: 'acme', site: 's1' }
  const env = (key: string, value: string, context: string, id = `${key}-${context}`) => ({
    key,
    values: [{ id, value, context }],
  })

  it('reads the names of the context and of all contexts', async () => {
    const list = [
      env('A', 'x', 'production'),
      env('B', 'x', 'all'),
      env('C', 'x', 'dev'),
      env('TILL_SYNC', text, 'production'),
    ]
    const { api } = adapter('netlify', options, () => ({ body: list }))
    expect(await api.read()).toEqual({ names: new Set(['A', 'B', 'TILL_SYNC']), record })
  })

  it('removes the value of its own context only', async () => {
    const list = [env('OLD', 'x', 'production'), env('SHARED', 'x', 'all')]
    const { api, calls } = adapter('netlify', options, c =>
      c.method === 'GET' ? { body: list } : undefined,
    )
    await api.apply([], ['OLD', 'SHARED'], record, { remove: [] })
    expect(lines(calls).filter(l => l.startsWith('DELETE'))).toEqual([
      `DELETE ${N}/OLD/value/OLD-production?site_id=s1`,
    ])
  })

  it('creates the new variables in one call, and changes the others one by one', async () => {
    const list = [env('A', 'x', 'production')]
    const { api, calls } = adapter('netlify', options, c =>
      c.method === 'GET' ? { body: list } : undefined,
    )
    await api.apply(set, [], record, { remove: [] })
    const wrote = calls.filter(c => c.method !== 'GET')
    expect(wrote).toContainEqual({
      method: 'PATCH',
      url: `${N}/A?site_id=s1`,
      body: { context: 'production', value: 'a1' },
    })
    expect(
      wrote.filter(c => c.method === 'POST').flatMap(c => c.body as { key: string }[]),
    ).toEqual([
      { key: 'B', values: [{ value: 'b1', context: 'production' }] },
      { key: 'TILL_SYNC', values: [{ value: text, context: 'production' }] },
    ])
  })
})

describe('the Render target', () => {
  const R = 'https://api.render.com/v1/services/production/env-vars'

  it('reads all the pages', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({
      envVar: { key: `K${i}`, value: 'x' },
      cursor: `c${i}`,
    }))
    const last = [{ envVar: { key: 'TILL_SYNC', value: text }, cursor: 'z' }]
    const { api, calls } = adapter('render', {}, c => ({
      body: c.url.includes('cursor') ? last : page,
    }))
    const state = await api.read()
    expect([state.names.size, state.record]).toEqual([101, record])
    expect(lines(calls)).toEqual([`GET ${R}?limit=100`, `GET ${R}?limit=100&cursor=c99`])
  })

  it('writes each variable', async () => {
    const { api, calls } = adapter('render', {})
    await api.apply(set, ['OLD'], record, { remove: [] })
    expect(calls).toContainEqual({ method: 'PUT', url: `${R}/A`, body: { value: 'a1' } })
    expect(calls).toContainEqual({ method: 'PUT', url: `${R}/TILL_SYNC`, body: { value: text } })
    expect(lines(calls)).toContain(`DELETE ${R}/OLD`)
  })
})

describe('the GitHub target', () => {
  const G = 'https://api.github.com/repos/acme/app'
  const options = { repo: 'acme/app' }

  it('reads all the pages of the secrets, and the record from a variable', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ name: `K${i}` }))
    const { api, calls } = adapter('github', options, c => {
      if (c.url.endsWith('/TILL_SYNC')) return { body: { value: text } }
      return { body: { secrets: c.url.endsWith('page=1') ? page : [] } }
    })
    const state = await api.read()
    expect([state.names.size, state.record]).toEqual([101, record])
    expect(lines(calls)).toEqual([
      `GET ${G}/environments/production/secrets?per_page=100&page=1`,
      `GET ${G}/environments/production/secrets?per_page=100&page=2`,
      `GET ${G}/environments/production/variables/TILL_SYNC`,
    ])
  })

  it('seals each secret, removes, then writes the record, or creates it', async () => {
    const { api, calls } = adapter(
      'github',
      options,
      c => {
        if (c.url.endsWith('public-key')) return { body: { key_id: 'k1', key: 'pub' } }
        return c.method === 'PATCH' ? { status: 404 } : { status: 204 }
      },
      'repo',
    )
    await api.apply(set.slice(0, 1), ['OLD'], record, { remove: [] })
    expect(calls).toEqual([
      { method: 'GET', url: `${G}/actions/secrets/public-key` },
      {
        method: 'PUT',
        url: `${G}/actions/secrets/A`,
        body: { encrypted_value: 'sealed(a1,pub)', key_id: 'k1' },
      },
      { method: 'DELETE', url: `${G}/actions/secrets/OLD` },
      {
        method: 'PATCH',
        url: `${G}/actions/variables/TILL_SYNC`,
        body: { name: 'TILL_SYNC', value: text },
      },
      {
        method: 'POST',
        url: `${G}/actions/variables`,
        body: { name: 'TILL_SYNC', value: text },
      },
    ])
  })

  it('has no record when the variable is not there, and fails when it cannot write it', async () => {
    const { api } = adapter('github', options, c =>
      c.url.includes('/variables/') ? { status: 403 } : { body: { secrets: [] } },
    )
    expect(await api.read()).toEqual({ names: new Set(), record: null })
    await expect(api.apply([], [], record, { remove: [] })).rejects.toThrow(
      'GitHub: write the TILL_SYNC variable: the API answered 403',
    )
  })
})

describe('the Cloudflare target', () => {
  const F = 'https://api.cloudflare.com/client/v4/accounts/acc/workers/scripts/production/secrets'

  it('reads the names, writes each secret and the marker, and removes the old marker', async () => {
    const { api, calls } = adapter('cloudflare', { account: 'acc' }, c =>
      c.method === 'GET' ? { body: { result: [{ name: 'A' }] } } : undefined,
    )
    expect(await api.read()).toEqual({ names: new Set(['A']), record: null })
    await api.apply(set.slice(0, 1), [], record, { add: 'TILL_SYNC_1', remove: ['TILL_SYNC_0'] })
    expect(calls.slice(1)).toEqual([
      { method: 'PUT', url: F, body: { name: 'A', text: 'a1', type: 'secret_text' } },
      { method: 'PUT', url: F, body: { name: 'TILL_SYNC_1', text: '1', type: 'secret_text' } },
      { method: 'DELETE', url: `${F}/TILL_SYNC_0` },
    ])
  })
})
