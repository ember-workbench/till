import vm from 'node:vm'

import { describe, expect, it } from 'vitest'

import type { Provider, Reference } from '../src/index.js'
import { storeError } from '../src/index.js'
import { parseManifest, resolveEnvironment, shortHash } from '../src/manifest/index.js'

const YAML = `
version: 1
environments:
  development: { local: true }
  production: {}
keys:
  DATABASE_URL:
    kind: secret
    type: url
    development: postgres://localhost/dev
    production: aws-sm://acme/app#database_url
  STRIPE_SECRET_KEY:
    kind: secret
    development: op://Dev/Stripe/secret_key
    production: aws-sm://acme/app#stripe
  WEB_CONCURRENCY:
    kind: server
    type: int
    default: 2
    production: eight
  SENTRY_DSN:
    kind: public
    optional: true
    production: op://Acme/Sentry/dsn
`

function manifest() {
  const parsed = parseManifest(YAML)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.manifest
}

/** A fake store: a map of reference to value, and a log of the batches. */
function fake(scheme: Provider['scheme'], data: Record<string, string>) {
  const calls: string[][] = []
  const provider: Provider = {
    scheme,
    name: scheme,
    async resolve(refs: Reference[]) {
      calls.push(refs.map(r => r.raw))
      return new Map(
        refs.map(r => [
          r.raw,
          r.raw in data
            ? { ok: true as const, value: data[r.raw]!, version: 'v1' }
            : { ok: false as const, error: storeError('not_found', `${r.raw} is not there`) },
        ]),
      )
    },
    async describe(refs: Reference[]) {
      calls.push(refs.map(r => r.raw))
      return new Map(refs.map(r => [r.raw, { ok: true as const, version: 'v1' }]))
    },
  }
  return { provider, calls }
}

const ctx = { environment: 'production', env: {} }

describe('resolveEnvironment', () => {
  it('reads each store in one batch and coerces each value', async () => {
    const m = manifest()
    const aws = fake('aws-sm', {
      'aws-sm://acme/app#database_url': 'postgres://db/acme',
      'aws-sm://acme/app#stripe': 'sk_live_123456',
    })
    const op = fake('op', { 'op://Acme/Sentry/dsn': 'https://k@sentry.io/1' })
    const result = await resolveEnvironment(
      m,
      m.environments[1]!,
      { 'aws-sm': aws.provider, op: op.provider },
      ctx,
    )
    expect(aws.calls).toHaveLength(1)
    expect(aws.calls[0]).toHaveLength(2)
    expect(result.keys.map(k => [k.key.name, k.status])).toEqual([
      ['DATABASE_URL', 'ok'],
      ['STRIPE_SECRET_KEY', 'ok'],
      ['WEB_CONCURRENCY', 'invalid'],
      ['SENTRY_DSN', 'ok'],
    ])
    expect(result.keys[2]!.invalid).toBe('type int: the value is not an integer')
    expect(result.envVars).toEqual({
      DATABASE_URL: 'postgres://db/acme',
      STRIPE_SECRET_KEY: 'sk_live_123456',
      SENTRY_DSN: 'https://k@sentry.io/1',
    })
    expect(result.ok).toBe(false)
  })

  it('reports a store error with the reference, and a missing provider', async () => {
    const m = manifest()
    const aws = fake('aws-sm', {})
    const result = await resolveEnvironment(m, m.environments[1]!, { 'aws-sm': aws.provider }, ctx)
    expect(result.keys[0]!.error).toEqual({
      code: 'not_found',
      message: 'aws-sm://acme/app#database_url is not there',
    })
    expect(result.keys[3]!.error?.code).toBe('unavailable')
  })

  it('gives literals and defaults a version from a hash', async () => {
    const m = manifest()
    const op = fake('op', { 'op://Dev/Stripe/secret_key': 'sk_test_1' })
    const result = await resolveEnvironment(
      m,
      m.environments[0]!,
      { op: op.provider },
      { ...ctx, environment: 'development' },
    )
    expect(result.keys[0]!.version).toBe(`literal:${await shortHash('postgres://localhost/dev')}`)
    expect(result.keys[2]!.version).toBe(`default:${await shortHash('2')}`)
    expect(result.keys[3]!.status).toBe('none')
    expect(result.ok).toBe(true)
  })

  it('reads no value with describeOnly', async () => {
    const m = manifest()
    const aws = fake('aws-sm', {
      'aws-sm://acme/app#database_url': 'x',
      'aws-sm://acme/app#stripe': 'y',
    })
    const op = fake('op', {})
    const result = await resolveEnvironment(
      m,
      m.environments[1]!,
      { 'aws-sm': aws.provider, op: op.provider },
      ctx,
      {
        describeOnly: true,
      },
    )
    expect(result.keys[0]!.raw).toBeUndefined()
    expect(result.keys[0]!.version).toBe('v1')
    expect(result.envVars).not.toHaveProperty('DATABASE_URL')
  })

  it('never puts the message of a thrown provider error in the result', async () => {
    const m = manifest()
    const thrower: Provider = {
      scheme: 'aws-sm',
      name: 'AWS',
      resolve: () => Promise.reject(new TypeError('sk_live_123456 leaked')),
      describe: () => Promise.reject(new TypeError('x')),
    }
    const result = await resolveEnvironment(m, m.environments[1]!, { 'aws-sm': thrower }, ctx)
    expect(JSON.stringify(result.keys.map(k => k.error))).not.toContain('sk_live')
    expect(result.keys[0]!.error?.message).toBe('AWS failed (TypeError)')
  })

  it('reports a store that gives no answer for a reference', async () => {
    const m = manifest()
    const silent: Provider = {
      scheme: 'aws-sm',
      name: 'AWS',
      resolve: async () => new Map(),
      describe: async () => new Map(),
    }
    const result = await resolveEnvironment(m, m.environments[1]!, { 'aws-sm': silent }, ctx)
    expect(result.keys[0]!.status).toBe('error')
    expect(result.keys[0]!.error?.message).toBe(
      'AWS gave no answer for aws-sm://acme/app#database_url',
    )
  })

  it('names a thrown value that is not an Error with the word error', async () => {
    const m = manifest()
    const thrower: Provider = {
      scheme: 'aws-sm',
      name: 'AWS',
      resolve: () => Promise.reject('sk_live_123456'),
      describe: () => Promise.reject('x'),
    }
    const result = await resolveEnvironment(m, m.environments[1]!, { 'aws-sm': thrower }, ctx)
    expect(result.keys[0]!.error?.message).toBe('AWS failed (error)')
  })

  it('reads an answer from an object with get, or a Map of another realm', async () => {
    const m = manifest()
    const answer = { ok: true as const, value: 'https://x.test', version: 'v1' }
    const duck = { get: () => answer }
    const foreign = new (vm.runInNewContext('Map') as MapConstructor)([
      ['aws-sm://acme/app#database_url', answer],
    ])
    for (const given of [duck, foreign]) {
      const provider = {
        scheme: 'aws-sm',
        name: 'AWS',
        resolve: async () => given,
        describe: async () => given,
      } as unknown as Provider
      const result = await resolveEnvironment(m, m.environments[1]!, { 'aws-sm': provider }, ctx)
      expect(result.keys[0]!.status).toBe('ok')
      expect(result.envVars['DATABASE_URL']).toBe('https://x.test')
    }
  })

  it('rejects with a TypeError when a provider gives undefined', async () => {
    const m = manifest()
    const provider = {
      scheme: 'aws-sm',
      name: 'AWS',
      resolve: async () => undefined,
      describe: async () => undefined,
    } as unknown as Provider
    await expect(
      resolveEnvironment(m, m.environments[1]!, { 'aws-sm': provider }, ctx),
    ).rejects.toThrow(TypeError)
  })

  it('marks a key with no source and no optional flag as missing', async () => {
    const m = manifest()
    const key = m.keys[0]!
    const bare = { ...m, keys: [{ ...key, values_by_env: {} }] }
    const result = await resolveEnvironment(bare, m.environments[1]!, {}, ctx)
    expect(result.keys[0]!.status).toBe('missing')
    expect(result.ok).toBe(false)
    expect(result.stores).toEqual([])
  })

  it('reads only the keys that the option names', async () => {
    const m = manifest()
    const result = await resolveEnvironment(m, m.environments[0]!, {}, ctx, {
      keys: ['WEB_CONCURRENCY'],
    })
    expect(result.keys.map(k => k.key.name)).toEqual(['WEB_CONCURRENCY'])
  })
})
