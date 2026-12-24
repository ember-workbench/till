import { describe, expect, it } from 'vitest'

import type { Reference } from '@till-ts/core'
import { parseReference } from '@till-ts/core'

import { vault, vaultError } from '../src/index.js'

const refs = (...raws: string[]): Reference[] => raws.map(parseReference)

function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> })
    const route = routes[url] ?? { status: 404 }
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

const env = { VAULT_ADDR: 'https://vault.acme.test/', VAULT_TOKEN: 'hvs.token' }
const ctx = { environment: 'production', env }

describe('the Vault provider', () => {
  it('reads each path once, with the token, and gives the version', async () => {
    const http = fakeFetch({
      'https://vault.acme.test/v1/secret/data/acme/production/app': {
        body: { data: { data: { stripe_key: 'sk_live_x', port: 5432 }, metadata: { version: 6 } } },
      },
    })
    const result = await vault({ fetch: http.fetch, readTokenFile: async () => undefined }).resolve(
      refs(
        'vault://secret/acme/production/app#stripe_key',
        'vault://secret/acme/production/app#port',
        'vault://secret/acme/production/app#nope',
      ),
      ctx,
    )
    expect(http.calls).toHaveLength(1)
    expect(http.calls[0]!.headers['X-Vault-Token']).toBe('hvs.token')
    expect(result.get('vault://secret/acme/production/app#stripe_key')).toEqual({
      ok: true,
      value: 'sk_live_x',
      version: '6',
    })
    expect(result.get('vault://secret/acme/production/app#port')).toMatchObject({ value: '5432' })
    expect(result.get('vault://secret/acme/production/app#nope')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  it('maps 403 and 404, and needs an address and a token', async () => {
    const http = fakeFetch({ 'https://vault.acme.test/v1/kv/data/denied': { status: 403 } })
    const v = vault({ fetch: http.fetch, readTokenFile: async () => undefined })
    const result = await v.resolve(refs('vault://kv/denied#a', 'vault://kv/missing#a'), ctx)
    expect(result.get('vault://kv/denied#a')).toMatchObject({
      ok: false,
      error: { code: 'access_denied' },
    })
    expect(result.get('vault://kv/missing#a')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    const none = await v.resolve(refs('vault://kv/app#a'), { environment: 'x', env: {} })
    expect(none.get('vault://kv/app#a')).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    })
    const noToken = await v.resolve(refs('vault://kv/app#a'), {
      environment: 'x',
      env: { VAULT_ADDR: 'http://v' },
    })
    expect(noToken.get('vault://kv/app#a')).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    })
  })

  it('uses OpenBao env vars, the namespace and the token file', async () => {
    const http = fakeFetch({
      'http://bao:8200/v1/kv/data/app': {
        body: { data: { data: { a: '1' }, metadata: { version: 1 } } },
      },
    })
    const result = await vault({ fetch: http.fetch, readTokenFile: async () => 's.file' }).resolve(
      refs('vault://kv/app#a'),
      {
        environment: 'x',
        env: { BAO_ADDR: 'http://bao:8200' },
        vault: { namespace: 'acme' },
      },
    )
    expect(result.get('vault://kv/app#a')).toMatchObject({ ok: true, value: '1' })
    expect(http.calls[0]!.headers).toEqual({
      'X-Vault-Token': 's.file',
      'X-Vault-Namespace': 'acme',
    })
  })

  it('describes with the metadata path: no value is read', async () => {
    const http = fakeFetch({
      'https://vault.acme.test/v1/secret/metadata/app': { body: { data: { current_version: 9 } } },
    })
    const result = await vault({
      fetch: http.fetch,
      readTokenFile: async () => undefined,
    }).describe(refs('vault://secret/app#a'), ctx)
    expect(http.calls[0]!.url).toContain('/metadata/')
    expect(result.get('vault://secret/app#a')).toEqual({ ok: true, version: '9' })
  })

  it('reads an answer with no data and no version', async () => {
    const http = fakeFetch({
      'https://vault.acme.test/v1/kv/data/none': { body: {} },
      'https://vault.acme.test/v1/kv/data/bare': {
        body: { data: { data: { a: null, b: { c: 1 } } } },
      },
      'https://vault.acme.test/v1/kv/metadata/none': { body: {} },
    })
    const v = vault({ fetch: http.fetch })
    const result = await v.resolve(
      refs('vault://kv/none#a', 'vault://kv/bare#a', 'vault://kv/bare#b'),
      ctx,
    )
    expect(result.get('vault://kv/none#a')).toEqual({
      ok: false,
      error: { code: 'not_found', message: '"kv/none" has no key "a"' },
    })
    expect(result.get('vault://kv/bare#a')).toEqual({ ok: true, value: 'null', version: '' })
    expect(result.get('vault://kv/bare#b')).toMatchObject({ value: '{"c":1}' })
    expect((await v.describe(refs('vault://kv/none#a'), ctx)).get('vault://kv/none#a')).toEqual({
      ok: true,
      version: '',
    })
  })

  it('gives the same store error for each key of a path that fails', async () => {
    const http = fakeFetch({ 'https://vault.acme.test/v1/kv/metadata/a%20b/c': { status: 503 } })
    const result = await vault({ fetch: http.fetch }).describe(
      refs('vault://kv/a b/c#x', 'vault://kv/a b/c#y', 'vault://kv/gone#x'),
      ctx,
    )
    const sealed = {
      ok: false,
      error: { code: 'unavailable', message: 'Vault is sealed or in standby' },
    }
    expect([...result]).toEqual([
      ['vault://kv/a b/c#x', sealed],
      ['vault://kv/a b/c#y', sealed],
      [
        'vault://kv/gone#x',
        { ok: false, error: { code: 'not_found', message: '"kv/gone" is not found' } },
      ],
    ])
  })

  it('names the error of the network, and never its text', async () => {
    const one = async (error: unknown) =>
      (
        await vault({ fetch: (() => Promise.reject(error)) as typeof fetch }).resolve(
          refs('vault://kv/app#a'),
          ctx,
        )
      ).get('vault://kv/app#a')
    expect(await one(new TypeError('sk_live_x'))).toEqual({
      ok: false,
      error: {
        code: 'unavailable',
        message: 'Vault at https://vault.acme.test cannot be reached (TypeError)',
      },
    })
    expect(await one(undefined)).toMatchObject({
      error: { message: 'Vault at https://vault.acme.test cannot be reached (Error)' },
    })
  })

  it('gives the store error of each status', () => {
    expect([404, 403, 401, 503, 500].map(status => vaultError(status, 'it'))).toEqual([
      { code: 'not_found', message: 'it is not found' },
      {
        code: 'access_denied',
        message: 'permission denied on it, or the token is not valid',
      },
      {
        code: 'unauthenticated',
        message: 'the Vault token is not valid. Run `vault login`',
      },
      { code: 'unavailable', message: 'Vault is sealed or in standby' },
      { code: 'unavailable', message: 'Vault answered 500 for it' },
    ])
  })

  it('sends the abort signal of the context', async () => {
    const seen: unknown[] = []
    const fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init?.signal)
      return new Response('{}')
    }) as typeof globalThis.fetch
    const { signal } = new AbortController()
    await vault({ fetch }).resolve(refs('vault://kv/app#a'), { ...ctx, signal })
    await vault({ fetch }).resolve(refs('vault://kv/app#a'), ctx)
    expect(seen).toEqual([signal, undefined])
  })

  it('uses the settings of the environment before the env vars', async () => {
    const http = fakeFetch({})
    await vault({ fetch: http.fetch }).resolve(refs('vault://kv/app#a'), {
      environment: 'x',
      env: { ...env, VAULT_NAMESPACE: 'from-env' },
      vault: { address: 'http://yml//', namespace: 'from-yml' },
    })
    expect(http.calls).toEqual([
      {
        url: 'http://yml/v1/kv/data/app',
        headers: { 'X-Vault-Token': 'hvs.token', 'X-Vault-Namespace': 'from-yml' },
      },
    ])
  })

  describe('doctor', () => {
    const doctor = (status: number, context: object = { env }) =>
      vault({
        fetch: fakeFetch({ 'https://vault.acme.test/v1/auth/token/lookup-self': { status } }).fetch,
        readTokenFile: async () => undefined,
      }).doctor!({ environment: 'x', env: {}, ...context })
    const address = { ok: true, label: 'Vault address: https://vault.acme.test' }
    const token = { ok: true, label: 'Vault token: found' }

    it('checks the address, the token and that Vault accepts the token', async () => {
      expect(await doctor(200)).toEqual([address, token, { ok: true, label: 'Vault token: valid' }])
    })

    it('says that the token is not valid', async () => {
      expect(await doctor(403)).toEqual([
        address,
        token,
        { ok: false, label: 'Vault token: not valid', hint: 'Run `vault login`' },
      ])
    })

    it('does not say that the token is not valid when Vault cannot answer', async () => {
      expect((await doctor(503))[2]).toEqual({
        ok: false,
        label: 'Vault token: not checked',
        hint: 'Vault is sealed or in standby',
      })
      const offline = vault({ fetch: (() => Promise.reject(new TypeError('x'))) as typeof fetch })
      expect((await offline.doctor!(ctx))[2]).toEqual({
        ok: false,
        label: 'Vault token: not checked',
        hint: 'Vault at https://vault.acme.test cannot be reached (TypeError)',
      })
    })

    it('says what is not set, and makes no request', async () => {
      const noAddress = {
        ok: false,
        label: 'Vault address: not set',
        hint: 'Set VAULT_ADDR, or vault.address in till.yml',
      }
      const noToken = {
        ok: false,
        label: 'Vault token: not found',
        hint: 'Run `vault login`, or set VAULT_TOKEN',
      }
      expect(await doctor(200, {})).toEqual([noAddress, noToken])
      expect(await doctor(200, { env: { VAULT_TOKEN: 't' } })).toEqual([noAddress, token])
      expect(await doctor(200, { env: { VAULT_ADDR: env.VAULT_ADDR } })).toEqual([address, noToken])
    })
  })

  it('does not read a name of Object.prototype as a key', async () => {
    const http = fakeFetch({
      'https://vault.acme.test/v1/kv/data/app': { body: { data: { data: { a: '1' } } } },
    })
    const raw = 'vault://kv/app#constructor'
    expect((await vault({ fetch: http.fetch }).resolve(refs(raw), ctx)).get(raw)).toEqual({
      ok: false,
      error: { code: 'not_found', message: '"kv/app" has no key "constructor"' },
    })
  })

  it('does not show the user and the password of the address', async () => {
    const v = vault({ fetch: (() => Promise.reject(new TypeError('x'))) as typeof fetch })
    const context = {
      environment: 'x',
      env: { VAULT_ADDR: 'https://joe:p/ss@vault.acme.test', VAULT_TOKEN: 't' },
    }
    const raw = 'vault://kv/app#a'
    expect((await v.resolve(refs(raw), context)).get(raw)).toMatchObject({
      error: { message: 'Vault at https://***@vault.acme.test cannot be reached (TypeError)' },
    })
    expect((await v.doctor!(context))[0]).toEqual({
      ok: true,
      label: 'Vault address: https://***@vault.acme.test',
    })
  })

  it.each([
    ['joe:p/ss@vault.acme.test:8200', '***@vault.acme.test:8200'],
    ['https:/joe:p@vault.acme.test', 'https:/***@vault.acme.test'],
    ['https:joe:p@vault.acme.test', '***@vault.acme.test'],
    ['HTTPS://joe:p\nq@vault.acme.test', 'HTTPS://***@vault.acme.test'],
    ['https://vault.acme.test:8200', 'https://vault.acme.test:8200'],
  ])('does not show the password of the address %j', async (address, label) => {
    const context = { environment: 'x', env: { VAULT_ADDR: address, VAULT_TOKEN: 't' } }
    const v = vault({ fetch: (() => Promise.reject(new TypeError('x'))) as typeof fetch })
    expect((await v.doctor!(context))[0]!.label).toBe(`Vault address: ${label}`)
  })

  it('reads the token file one time for all the paths', async () => {
    let reads = 0
    const readTokenFile = async () => {
      reads++
      return 's.file'
    }
    const http = fakeFetch({})
    const v = vault({ fetch: http.fetch, readTokenFile })
    const context = { environment: 'x', env: { VAULT_ADDR: 'http://v' } }
    await v.resolve(refs('vault://kv/a#x', 'vault://kv/b#x', 'vault://kv/c#x'), context)
    expect(http.calls.map(c => c.headers['X-Vault-Token'])).toEqual(Array(3).fill('s.file'))
    expect(reads).toBe(1)
    await v.describe(refs('vault://kv/a#x', 'vault://kv/b#x'), context)
    expect(reads).toBe(2)
    await v.doctor!(context)
    expect(reads).toBe(3)
  })

  it('has no method that writes', () => {
    expect(Object.keys(vault()).sort()).toEqual(['describe', 'doctor', 'name', 'resolve', 'scheme'])
  })
})
