import { describe, expect, it } from 'vitest'

import {
  TillMissingKeysError,
  defineManifest,
  int,
  oneOf,
  publicKey,
  secret,
  server,
  string,
} from '@till-ts/core'

import { CONFIG_NAME, TillLeakError, nextPublicEnv, withTill } from '../src/index.js'
import { tillPublic } from '../src/client.js'

const manifest = defineManifest({
  STRIPE_SECRET_KEY: secret(string),
  STRIPE_PUBLISHABLE_KEY: publicKey(string),
  CHECKOUT_MODE: publicKey(oneOf(['hosted', 'embedded']), 'hosted'),
  MAX_ITEMS: publicKey(int, undefined, { optional: true }),
  WEB_CONCURRENCY: server(int, 2),
})

const source = {
  STRIPE_SECRET_KEY: 'sk_live_abcdefghijk',
  STRIPE_PUBLISHABLE_KEY: 'pk_live_1',
  MAX_ITEMS: '4',
  WEB_CONCURRENCY: '8',
}

describe('withTill', () => {
  it('gives each public key a NEXT_PUBLIC_ name, and no other key', () => {
    const config = withTill({ reactStrictMode: true, env: { OTHER: 'x' } }, { manifest, source })
    expect(config.reactStrictMode).toBe(true)
    expect(config.env).toEqual({
      OTHER: 'x',
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_live_1',
      NEXT_PUBLIC_CHECKOUT_MODE: 'hosted',
      NEXT_PUBLIC_MAX_ITEMS: '4',
      [CONFIG_NAME]:
        '{"STRIPE_PUBLISHABLE_KEY":"pk_live_1","CHECKOUT_MODE":"hosted","MAX_ITEMS":4}',
    })
    expect(JSON.stringify(config)).not.toContain('sk_live')
    expect(JSON.stringify(config)).not.toContain('WEB_CONCURRENCY')
  })

  it('fails when a secret has a NEXT_PUBLIC_ name', () => {
    expect(() =>
      nextPublicEnv(manifest, { ...source, NEXT_PUBLIC_STRIPE_SECRET_KEY: 'sk_live_abcdefghijk' }),
    ).toThrow(TillLeakError)
    expect(() => withTill({ env: { WEB_CONCURRENCY: '8' } }, { manifest, source })).toThrow(
      /server key/,
    )
  })

  it('names the key, the kind and the fix in the leak messages', () => {
    expect(() =>
      nextPublicEnv(manifest, { ...source, NEXT_PUBLIC_STRIPE_SECRET_KEY: 'sk_live_abcdefghijk' }),
    ).toThrow(
      'NEXT_PUBLIC_STRIPE_SECRET_KEY is set, and STRIPE_SECRET_KEY is a secret key. Next.js would put it in the browser bundle. Remove NEXT_PUBLIC_STRIPE_SECRET_KEY.',
    )
    expect(() => nextPublicEnv(manifest, { ...source, NEXT_PUBLIC_WEB_CONCURRENCY: '8' })).toThrow(
      /NEXT_PUBLIC_WEB_CONCURRENCY is set, and WEB_CONCURRENCY is a server key\./,
    )
    expect(() => withTill({ env: { STRIPE_SECRET_KEY: 'x' } }, { manifest, source })).toThrow(
      'next.config env has STRIPE_SECRET_KEY, a secret key. Next.js would put it in the browser bundle.',
    )
  })

  it('lets the env of the config keep a public key and an unknown name', () => {
    const config = withTill(
      { env: { CHECKOUT_MODE: 'embedded', OTHER: 'x' } },
      { manifest, source },
    )
    expect(config.env.OTHER).toBe('x')
    expect(config.env.CHECKOUT_MODE).toBe('embedded')
  })

  it('reads process.env when no source is given', () => {
    const before = process.env.STRIPE_PUBLISHABLE_KEY
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_live_2'
    try {
      expect(withTill({}, { manifest }).env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY).toBe('pk_live_2')
      expect(nextPublicEnv(manifest).NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY).toBe('pk_live_2')
    } finally {
      if (before === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY
      else process.env.STRIPE_PUBLISHABLE_KEY = before
    }
  })

  it('fails when a public key is missing or bad, with no value', () => {
    const error = (() => {
      try {
        nextPublicEnv(manifest, { MAX_ITEMS: 'many', STRIPE_SECRET_KEY: 'sk_live_abcdefghijk' })
      } catch (e) {
        return e as Error
      }
    })()
    expect(error).toBeInstanceOf(TillMissingKeysError)
    expect(error!.message).toContain('STRIPE_PUBLISHABLE_KEY')
    expect(error!.message).toContain('MAX_ITEMS')
    expect(error!.message).not.toContain('sk_live')
  })
})

describe('tillPublic', () => {
  it('reads the inlined JSON, typed', () => {
    const json = withTill({ env: {} }, { manifest, source }).env[CONFIG_NAME]
    expect(tillPublic(manifest, json)).toEqual({
      STRIPE_PUBLISHABLE_KEY: 'pk_live_1',
      CHECKOUT_MODE: 'hosted',
      MAX_ITEMS: 4,
    })
  })

  it('keeps out a value of the wrong type', () => {
    expect(tillPublic(manifest, '{"CHECKOUT_MODE":"popup","STRIPE_SECRET_KEY":"sk"}')).toEqual({
      CHECKOUT_MODE: 'hosted',
    })
  })
})
