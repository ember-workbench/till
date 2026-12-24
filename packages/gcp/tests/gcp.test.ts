import { describe, expect, it, vi } from 'vitest'

import type { Reference } from '@till-ts/core'
import { parseReference } from '@till-ts/core'

import { gcpError, gcpSecretManager } from '../src/index.js'

const google = vi.hoisted(() => ({ made: 0, signedIn: true }))
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    constructor() {
      google.made++
    }
    /** As in the real library, a client keeps the credentials that it read first. */
    private valid = google.signedIn
    getAccessToken = async () => {
      if (!this.valid) throw new Error('invalid_grant')
      return 'adc-token'
    }
  },
}))

const refs = (...raws: string[]): Reference[] => raws.map(parseReference)
const ctx = { environment: 'production', env: {} }
const API = 'https://secretmanager.googleapis.com/v1/projects/acme-prod/secrets'

function fakeFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: { url: string; auth: string }[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>).Authorization! })
    const route = routes[url] ?? { status: 404 }
    return new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 })
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

describe('the GCP Secret Manager provider', () => {
  it('accesses the version and decodes the payload', async () => {
    const http = fakeFetch({
      [`${API}/stripe-key/versions/latest:access`]: {
        body: {
          name: 'projects/123/secrets/stripe-key/versions/7',
          payload: { data: btoa('sk_live_ü') },
        },
      },
    })
    const p = gcpSecretManager({ fetch: http.fetch, getToken: async () => 'ya29.token' })
    const result = await p.resolve(
      refs('gcp-sm://acme-prod/stripe-key', 'gcp-sm://acme-prod/gone@3'),
      ctx,
    )
    expect(http.calls[0]!.auth).toBe('Bearer ya29.token')
    // btoa takes Latin-1, so the test value is its UTF-8 bytes in Latin-1.
    expect(result.get('gcp-sm://acme-prod/stripe-key')).toEqual({
      ok: true,
      value: new TextDecoder().decode(Uint8Array.from('sk_live_ü', c => c.charCodeAt(0))),
      version: '7',
    })
    expect(result.get('gcp-sm://acme-prod/gone@3')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  it('describes with the version metadata, not :access', async () => {
    const http = fakeFetch({
      [`${API}/stripe-key/versions/latest`]: {
        body: { name: 'projects/123/secrets/stripe-key/versions/8', state: 'ENABLED' },
      },
    })
    const result = await gcpSecretManager({
      fetch: http.fetch,
      getToken: async () => 't',
    }).describe(refs('gcp-sm://acme-prod/stripe-key'), ctx)
    expect(http.calls[0]!.url.endsWith(':access')).toBe(false)
    expect(result.get('gcp-sm://acme-prod/stripe-key')).toEqual({ ok: true, version: '8' })
  })

  it('reports missing credentials', async () => {
    const p = gcpSecretManager({
      fetch: fakeFetch({}).fetch,
      getToken: () => Promise.reject(Object.assign(new Error('x'), { name: 'NoToken' })),
    })
    const result = await p.resolve(refs('gcp-sm://acme-prod/a'), ctx)
    expect(result.get('gcp-sm://acme-prod/a')).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    })
  })

  it('names the store and the error in each failure, and never the text of the error', async () => {
    const failing = (error: unknown) =>
      gcpSecretManager({
        fetch: (() => Promise.reject(error)) as typeof fetch,
        getToken: async () => 't',
      }).resolve(refs('gcp-sm://acme-prod/a'), ctx)
    expect(await failing(new TypeError('sk_live_x'))).toEqual(
      new Map([
        [
          'gcp-sm://acme-prod/a',
          {
            ok: false,
            error: {
              code: 'unavailable',
              message: 'GCP Secret Manager cannot be reached (TypeError)',
            },
          },
        ],
      ]),
    )
    expect((await failing(undefined)).get('gcp-sm://acme-prod/a')).toMatchObject({
      error: { message: 'GCP Secret Manager cannot be reached (Error)' },
    })
  })

  it('makes no request without a token, and names the error of the credentials', async () => {
    const http = fakeFetch({})
    const describeWith = (error: unknown) =>
      gcpSecretManager({ fetch: http.fetch, getToken: () => Promise.reject(error) }).describe(
        refs('gcp-sm://acme-prod/a'),
        ctx,
      )
    expect((await describeWith(new RangeError('x'))).get('gcp-sm://acme-prod/a')).toEqual({
      ok: false,
      error: {
        code: 'unauthenticated',
        message: 'no GCP credentials (RangeError). Run `gcloud auth application-default login`',
      },
    })
    expect((await describeWith(null)).get('gcp-sm://acme-prod/a')).toMatchObject({
      error: { message: expect.stringContaining('(Error)') },
    })
    expect(http.calls).toEqual([])
  })

  it('gives the store error of each status', async () => {
    expect([404, 403, 401, 500].map(status => gcpError(status, 'it'))).toEqual([
      { code: 'not_found', message: 'it is not found' },
      { code: 'access_denied', message: 'permission denied on it' },
      {
        code: 'unauthenticated',
        message: 'the GCP credentials are not valid. Run `gcloud auth application-default login`',
      },
      { code: 'unavailable', message: 'GCP answered 500 for it' },
    ])
    const http = fakeFetch({ [`${API}/a/versions/3`]: { status: 403 } })
    const p = gcpSecretManager({ fetch: http.fetch, getToken: async () => 't' })
    expect(await p.describe(refs('gcp-sm://acme-prod/a@3'), ctx)).toEqual(
      new Map([
        [
          'gcp-sm://acme-prod/a@3',
          {
            ok: false,
            error: {
              code: 'access_denied',
              message: 'permission denied on secret "acme-prod/a" version 3',
            },
          },
        ],
      ]),
    )
  })

  it('reads an answer with no payload and no name as an empty value and version', async () => {
    const http = fakeFetch({ [`${API}/a/versions/latest:access`]: { body: {} } })
    const p = gcpSecretManager({ fetch: http.fetch, getToken: async () => 't' })
    expect(
      (await p.resolve(refs('gcp-sm://acme-prod/a'), ctx)).get('gcp-sm://acme-prod/a'),
    ).toEqual({ ok: true, value: '', version: '' })
  })

  it('checks the credentials for `till doctor`', async () => {
    const found = gcpSecretManager({ getToken: async () => 't' })
    expect(await found.doctor!(ctx)).toEqual([{ ok: true, label: 'GCP credentials: found' }])
    const none = gcpSecretManager({ getToken: () => Promise.reject(new Error('x')) })
    expect(await none.doctor!(ctx)).toEqual([
      {
        ok: false,
        label: 'GCP credentials: not found',
        hint: 'Run `gcloud auth application-default login`, or run with a service account',
      },
    ])
  })

  it('makes one credential for all the secrets', async () => {
    const http = fakeFetch({})
    const p = gcpSecretManager({ fetch: http.fetch })
    await p.resolve(refs('gcp-sm://acme-prod/a', 'gcp-sm://acme-prod/b'), ctx)
    await p.describe(refs('gcp-sm://acme-prod/c'), ctx)
    expect(http.calls.map(c => c.auth)).toEqual(Array(3).fill('Bearer adc-token'))
    expect(google.made).toBe(1)
  })

  it('reads the default credentials again after they fail', async () => {
    const url = `${API}/a/versions/latest:access`
    const status = { status: 401 as number, body: { payload: { data: btoa('v') } } }
    const p = gcpSecretManager({ fetch: fakeFetch({ [url]: status }).fetch })
    const raw = 'gcp-sm://acme-prod/a'
    const code = async () => {
      const result = (await p.resolve(refs(raw), ctx)).get(raw)!
      return result.ok ? result.value : result.error.code
    }

    // Secret Manager refuses the token, so the next call reads the credentials again.
    expect(await code()).toBe('unauthenticated')
    status.status = 200
    google.signedIn = false
    expect(await code()).toBe('unauthenticated')
    // The library refuses the credentials. After a login, the next call works.
    google.signedIn = true
    expect(await code()).toBe('v')
  })

  it('uses GOOGLE_OAUTH_ACCESS_TOKEN before the default credentials', async () => {
    const http = fakeFetch({})
    await gcpSecretManager({ fetch: http.fetch }).resolve(refs('gcp-sm://acme-prod/a'), {
      environment: 'production',
      env: { GOOGLE_OAUTH_ACCESS_TOKEN: 'env-token' },
    })
    expect(http.calls[0]!.auth).toBe('Bearer env-token')
  })

  it('gives the abort signal of the context to the request', async () => {
    const seen: unknown[] = []
    const fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init?.signal)
      return new Response('{}')
    }) as typeof globalThis.fetch
    const { signal } = new AbortController()
    const p = gcpSecretManager({ fetch, getToken: async () => 't' })
    await p.resolve(refs('gcp-sm://acme-prod/a'), { ...ctx, signal })
    await p.resolve(refs('gcp-sm://acme-prod/a'), ctx)
    expect(seen).toEqual([signal, undefined])
  })

  it('has no method that writes', () => {
    expect(Object.keys(gcpSecretManager()).sort()).toEqual([
      'describe',
      'doctor',
      'name',
      'resolve',
      'scheme',
    ])
  })
})
