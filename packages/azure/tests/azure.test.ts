import { describe, expect, it, vi } from 'vitest'

import type { Reference } from '@till-ts/core'
import { parseReference } from '@till-ts/core'

import { azureError, azureKeyVault } from '../src/index.js'

const azure = vi.hoisted(() => ({ made: 0, token: { token: 'default-token' } as unknown }))
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class {
    constructor() {
      azure.made++
    }
    getToken = async () => azure.token
  },
}))

const refs = (...raws: string[]): Reference[] => raws.map(parseReference)
const ctx = { environment: 'production', env: {} }
const KV = 'https://acme-prod.vault.azure.net/secrets'

function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: string[] = []
  const fetch = (async (url: string) => {
    calls.push(url)
    const route = routes[url] ?? { status: 404 }
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

describe('the Azure Key Vault provider', () => {
  it('reads the current or the pinned version', async () => {
    const http = fakeFetch({
      [`${KV}/stripe-key/?api-version=7.5`]: {
        body: { value: 'sk_live_a', id: `${KV}/stripe-key/aaa111` },
      },
      [`${KV}/stripe-key/bbb222?api-version=7.5`]: {
        body: { value: 'sk_live_b', id: `${KV}/stripe-key/bbb222` },
      },
      [`${KV}/denied/?api-version=7.5`]: { status: 403 },
    })
    const p = azureKeyVault({ fetch: http.fetch, getToken: async () => 't' })
    const result = await p.resolve(
      refs(
        'azure-kv://acme-prod/stripe-key',
        'azure-kv://acme-prod/stripe-key@bbb222',
        'azure-kv://acme-prod/denied',
      ),
      ctx,
    )
    expect(result.get('azure-kv://acme-prod/stripe-key')).toEqual({
      ok: true,
      value: 'sk_live_a',
      version: 'aaa111',
    })
    expect(result.get('azure-kv://acme-prod/stripe-key@bbb222')).toEqual({
      ok: true,
      value: 'sk_live_b',
      version: 'bbb222',
    })
    expect(result.get('azure-kv://acme-prod/denied')).toMatchObject({
      ok: false,
      error: { code: 'access_denied' },
    })
  })

  it('describes with the newest enabled version, over pages, with no value', async () => {
    const http = fakeFetch({
      [`${KV}/stripe-key/versions?api-version=7.5&maxresults=25`]: {
        body: {
          value: [{ id: `${KV}/stripe-key/old`, attributes: { enabled: true, created: 1 } }],
          nextLink: `${KV}/stripe-key/versions?page=2`,
        },
      },
      [`${KV}/stripe-key/versions?page=2`]: {
        body: {
          value: [
            { id: `${KV}/stripe-key/new`, attributes: { enabled: true, created: 3 } },
            { id: `${KV}/stripe-key/off`, attributes: { enabled: false, created: 9 } },
          ],
        },
      },
    })
    const result = await azureKeyVault({ fetch: http.fetch, getToken: async () => 't' }).describe(
      refs('azure-kv://acme-prod/stripe-key'),
      ctx,
    )
    expect(result.get('azure-kv://acme-prod/stripe-key')).toEqual({ ok: true, version: 'new' })
  })

  it('describes a pinned version with no request, and keeps the first of two equal dates', async () => {
    const list = `${KV}/k/versions?api-version=7.5&maxresults=25`
    const http = fakeFetch({
      [list]: { body: { value: [{ id: `${KV}/k/first` }, { id: `${KV}/k/second` }] } },
    })
    const p = azureKeyVault({ fetch: http.fetch, getToken: async () => 't' })
    const result = await p.describe(
      refs('azure-kv://acme-prod/k@pin', 'azure-kv://acme-prod/k'),
      ctx,
    )
    expect(result.get('azure-kv://acme-prod/k@pin')).toEqual({ ok: true, version: 'pin' })
    expect(result.get('azure-kv://acme-prod/k')).toEqual({ ok: true, version: 'first' })
    expect(http.calls).toEqual([list])
  })

  it('says when no version is enabled, and when a page fails', async () => {
    const http = fakeFetch({
      [`${KV}/off/versions?api-version=7.5&maxresults=25`]: {
        body: { value: [{ id: `${KV}/off/a`, attributes: { enabled: false, created: 1 } }] },
      },
      [`${KV}/none/versions?api-version=7.5&maxresults=25`]: { body: {} },
      [`${KV}/half/versions?api-version=7.5&maxresults=25`]: {
        body: { value: [{ id: `${KV}/half/a` }], nextLink: `${KV}/half/2` },
      },
      [`${KV}/half/2`]: { status: 500 },
    })
    const p = azureKeyVault({ fetch: http.fetch, getToken: async () => 't' })
    const names = ['off', 'none', 'half']
    const result = await p.describe(refs(...names.map(n => `azure-kv://acme-prod/${n}`)), ctx)
    const failure = (code: string, message: string) => ({ ok: false, error: { code, message } })
    expect([...result.values()]).toEqual([
      failure('not_found', 'secret "off" in vault "acme-prod" has no enabled version'),
      failure('not_found', 'secret "none" in vault "acme-prod" has no enabled version'),
      failure('unavailable', 'Azure Key Vault answered 500 for secret "half" in vault "acme-prod"'),
    ])
  })

  it('names the error of the network and of the credentials, and never its text', async () => {
    const one = async (options: Parameters<typeof azureKeyVault>[0]) =>
      (await azureKeyVault(options).resolve(refs('azure-kv://acme-prod/a'), ctx)).get(
        'azure-kv://acme-prod/a',
      )
    const failing = (error: unknown) => (() => Promise.reject(error)) as typeof fetch
    const getToken = async () => 't'
    expect(await one({ getToken, fetch: failing(new TypeError('sk_live_x')) })).toEqual({
      ok: false,
      error: { code: 'unavailable', message: 'Azure Key Vault cannot be reached (TypeError)' },
    })
    expect(await one({ getToken, fetch: failing(undefined) })).toMatchObject({
      error: { message: 'Azure Key Vault cannot be reached (Error)' },
    })
    const http = fakeFetch({})
    const noToken = (error: unknown) =>
      one({ fetch: http.fetch, getToken: () => Promise.reject(error) })
    expect(await noToken(new RangeError('x'))).toEqual({
      ok: false,
      error: {
        code: 'unauthenticated',
        message: 'no Azure credentials (RangeError). Run `az login`',
      },
    })
    expect(await noToken(null)).toMatchObject({
      error: { message: 'no Azure credentials (Error). Run `az login`' },
    })
    expect(http.calls).toEqual([])
  })

  it('gives the store error of each status', () => {
    expect([404, 403, 401, 500].map(status => azureError(status, 'it'))).toEqual([
      { code: 'not_found', message: 'it is not found' },
      { code: 'access_denied', message: 'permission denied on it' },
      {
        code: 'unauthenticated',
        message: 'the Azure credentials are not valid. Run `az login`',
      },
      { code: 'unavailable', message: 'Azure Key Vault answered 500 for it' },
    ])
  })

  it('reads an answer with no value and no id as an empty value and version', async () => {
    const http = fakeFetch({ [`${KV}/a/?api-version=7.5`]: { body: {} } })
    const p = azureKeyVault({ fetch: http.fetch, getToken: async () => 't' })
    expect([...(await p.resolve(refs('azure-kv://acme-prod/a'), ctx)).values()]).toEqual([
      { ok: true, value: '', version: '' },
    ])
  })

  it('checks the credentials for `till doctor`', async () => {
    const found = azureKeyVault({ getToken: async () => 't' })
    expect(await found.doctor!(ctx)).toEqual([{ ok: true, label: 'Azure credentials: found' }])
    azure.token = null
    expect(await azureKeyVault().doctor!(ctx)).toEqual([
      {
        ok: false,
        label: 'Azure credentials: not found',
        hint: 'Run `az login`, or run with a managed identity',
      },
    ])
    azure.token = { token: 'default-token' }
    expect(await azureKeyVault().doctor!(ctx)).toEqual([
      { ok: true, label: 'Azure credentials: found' },
    ])
  })

  it('makes one credential when two requests start at one time', async () => {
    vi.resetModules()
    const fresh = await import('../src/index.js')
    azure.made = 0
    const p = fresh.azureKeyVault({ fetch: fakeFetch({}).fetch })
    await p.resolve(refs('azure-kv://acme-prod/a', 'azure-kv://acme-prod/b'), ctx)
    expect(azure.made).toBe(1)
  })

  it('gives the abort signal of the context to the request', async () => {
    const seen: unknown[] = []
    const fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init?.signal)
      return new Response('{}')
    }) as typeof globalThis.fetch
    const { signal } = new AbortController()
    const p = azureKeyVault({ fetch, getToken: async () => 't' })
    await p.resolve(refs('azure-kv://acme-prod/a'), { ...ctx, signal })
    await p.resolve(refs('azure-kv://acme-prod/a'), ctx)
    expect(seen).toEqual([signal, undefined])
  })

  it('has no method that writes', () => {
    expect(Object.keys(azureKeyVault()).sort()).toEqual([
      'describe',
      'doctor',
      'name',
      'resolve',
      'scheme',
    ])
  })
})
