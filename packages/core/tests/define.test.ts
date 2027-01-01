import { describe, expect, expectTypeOf, it } from 'vitest'

import type { TillEnvOf, TillPublicOf } from '../src/index.js'
import {
  TillMissingKeysError,
  checkEnv,
  defineManifest,
  int,
  json,
  namesOfKind,
  publicKey,
  secret,
  server,
  string,
  url,
} from '../src/index.js'

/** A class shaped like a Real Enums class. */
class Mode extends String {
  static Hosted = new Mode('hosted')
  static Embedded = new Mode('embedded')
  static get values() {
    return [Mode.Hosted, Mode.Embedded]
  }
  static valueFor(raw: string) {
    return Mode.values.find(m => m.value === raw)
  }
  constructor(readonly value: string) {
    super(value)
  }
}

const manifest = defineManifest({
  STRIPE_SECRET_KEY: secret(string),
  CHECKOUT_MODE: publicKey(Mode, 'hosted'),
  WEB_CONCURRENCY: server(int, 2),
  LIMITS: server(json, { uploads: 10 }),
  SENTRY_DSN: publicKey(url, undefined, { optional: true }),
})

describe('defineManifest', () => {
  it('types the env and the public view', () => {
    type Env = TillEnvOf<typeof manifest>
    expectTypeOf<Env['STRIPE_SECRET_KEY']>().toEqualTypeOf<string>()
    expectTypeOf<Env['WEB_CONCURRENCY']>().toEqualTypeOf<number>()
    expectTypeOf<Env['CHECKOUT_MODE']>().toEqualTypeOf<Mode>()
    expectTypeOf<Env['SENTRY_DSN']>().toEqualTypeOf<string | undefined>()
    type Public = TillPublicOf<typeof manifest>
    expectTypeOf<keyof Public>().toEqualTypeOf<'CHECKOUT_MODE' | 'SENTRY_DSN'>()
  })

  it('reads typed values, with enum instances and defaults', () => {
    const env = checkEnv(manifest, { STRIPE_SECRET_KEY: 'sk', CHECKOUT_MODE: 'embedded' })
    expect(env.CHECKOUT_MODE).toBe(Mode.Embedded)
    expect(env.WEB_CONCURRENCY).toBe(2)
    expect(env.LIMITS).toEqual({ uploads: 10 })
    expect(env.SENTRY_DSN).toBeUndefined()
    expect(checkEnv(manifest, { STRIPE_SECRET_KEY: 'sk' }).CHECKOUT_MODE).toBe(Mode.Hosted)
  })

  it('gives no value for a secret that is optional and not set', () => {
    const optional = defineManifest({ SENTRY_TOKEN: secret(string, undefined, { optional: true }) })
    expect(checkEnv(optional, {}).SENTRY_TOKEN).toBeUndefined()
  })

  it('keeps the description of a key', () => {
    const described = publicKey(string, 'hosted', { description: 'The mode of the checkout' })
    expect(described.description).toBe('The mode of the checkout')
    expect(manifest.keys.WEB_CONCURRENCY).not.toHaveProperty('description')
  })

  it('gives the names of the keys of one kind, in manifest order', () => {
    expect(namesOfKind(manifest, 'secret')).toEqual(['STRIPE_SECRET_KEY'])
    expect(namesOfKind(manifest, 'server')).toEqual(['WEB_CONCURRENCY', 'LIMITS'])
    expect(namesOfKind(manifest, 'public')).toEqual(['CHECKOUT_MODE', 'SENTRY_DSN'])
  })

  it('reports every problem with the key, the kind and the type, never the value', () => {
    let error: unknown
    try {
      checkEnv(manifest, { WEB_CONCURRENCY: 'sk_live_eight' }, { environment: 'production' })
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(TillMissingKeysError)
    const message = (error as Error).message
    expect(message).toBe(
      [
        '1 key is missing, 1 key is not valid for production',
        '  STRIPE_SECRET_KEY  secret  string',
        '  WEB_CONCURRENCY    server  int     int: the value is not an integer',
      ].join('\n'),
    )
    expect(message).not.toContain('sk_live_eight')
  })
})
