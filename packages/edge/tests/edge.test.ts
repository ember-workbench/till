import { inspect } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { defineManifest, int, json, oneOf, publicKey, secret, server, string } from '@till-ts/core'

import { TillMissingKeysError, injectPublic, publicValues, tillEnv } from '../src/index.js'

const manifest = defineManifest({
  STRIPE_SECRET_KEY: secret(string),
  STRIPE_PUBLISHABLE_KEY: publicKey(string),
  CHECKOUT_MODE: publicKey(oneOf(['hosted', 'embedded']), 'hosted'),
  LIMITS: server(json, undefined, { optional: true }),
  WEB_CONCURRENCY: server(int, 2),
})

const bindings = () => ({
  STRIPE_SECRET_KEY: 'sk_live_abcdefghijk',
  STRIPE_PUBLISHABLE_KEY: 'pk_live_1',
  LIMITS: { uploads: 10 },
  WEB_CONCURRENCY: 8,
  CACHE: { get: () => undefined },
})

const page = '<html><head><script type="application/json" id="till-public"></script></head></html>'

afterEach(() => {
  vi.unstubAllGlobals()
  delete (globalThis as Record<string, unknown>).HTMLRewriter
})

describe('tillEnv', () => {
  it('reads the bindings, typed, with JSON vars', () => {
    const env = tillEnv(manifest, bindings())
    expect(env.STRIPE_SECRET_KEY).toBe('sk_live_abcdefghijk')
    expect(env.WEB_CONCURRENCY).toBe(8)
    expect(env.LIMITS).toEqual({ uploads: 10 })
    expect(env.CHECKOUT_MODE).toBe('hosted')
    expect(env).not.toHaveProperty('CACHE')
  })

  it('checks one time for each bindings object', () => {
    const b = bindings()
    expect(tillEnv(manifest, b)).toBe(tillEnv(manifest, b))
    expect(tillEnv(manifest, bindings())).not.toBe(tillEnv(manifest, b))
  })

  it('throws TillMissingKeysError, with no value', () => {
    let error: Error | undefined
    try {
      tillEnv(
        manifest,
        { STRIPE_PUBLISHABLE_KEY: 'pk', WEB_CONCURRENCY: 'many' },
        { hint: 'Run `till sync cloudflare-api -e production`.' },
      )
    } catch (e) {
      error = e as Error
    }
    expect(error).toBeInstanceOf(TillMissingKeysError)
    expect(error!.message).toBe(
      '1 key is missing, 1 key is not valid in bindings\n  STRIPE_SECRET_KEY  secret  string\n  WEB_CONCURRENCY    server  int     int: the value is not an integer\nRun `till sync cloudflare-api -e production`.',
    )
  })

  it('reads process.env when no bindings are given', () => {
    const saved = { ...process.env }
    Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_x', STRIPE_PUBLISHABLE_KEY: 'pk_x' })
    try {
      expect(tillEnv(manifest).STRIPE_PUBLISHABLE_KEY).toBe('pk_x')
    } finally {
      for (const k of ['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY'])
        if (!(k in saved)) delete process.env[k]
    }
  })
})

describe('tillEnv, text of a binding', () => {
  it('reads a number and a boolean as text, and a missing or null binding as absent', () => {
    const b = { STRIPE_SECRET_KEY: 's', STRIPE_PUBLISHABLE_KEY: 'p', WEB_CONCURRENCY: 3 }
    expect(tillEnv(manifest, b).WEB_CONCURRENCY).toBe(3)
    const nulls = { ...b, WEB_CONCURRENCY: null, LIMITS: null }
    const env = tillEnv(manifest, nulls)
    expect(env.WEB_CONCURRENCY).toBe(2)
    expect(env.LIMITS).toBeUndefined()
    expect(tillEnv(manifest, { ...b, LIMITS: true }).LIMITS).toBe(true)
  })

  it('reads a value that JSON cannot write as absent', () => {
    const loop: Record<string, unknown> = {}
    loop.self = loop
    const env = tillEnv(manifest, {
      STRIPE_SECRET_KEY: 's',
      STRIPE_PUBLISHABLE_KEY: 'p',
      LIMITS: loop,
    })
    expect(env.LIMITS).toBeUndefined()
  })

  it('reads a bigint as absent', () => {
    const env = tillEnv(manifest, {
      STRIPE_SECRET_KEY: 's',
      STRIPE_PUBLISHABLE_KEY: 'p',
      LIMITS: 10n,
    })
    expect(env.LIMITS).toBeUndefined()
  })

  it('keeps one result for each manifest of the same bindings', () => {
    const other = defineManifest({ A: server(string, 'a') })
    const b = bindings()
    const first = tillEnv(manifest, b)
    const second = tillEnv(other, b)
    expect(second).not.toBe(first)
    expect(tillEnv(other, b)).toBe(second)
    expect(tillEnv(manifest, b)).toBe(first)
  })

  it('does not show the values when it is inspected', () => {
    const env = tillEnv(manifest, bindings())
    expect(inspect(env)).toBe('TillEnv(5 keys)')
  })

  it('gives the default hint to the error', () => {
    expect(() => tillEnv(manifest, {})).toThrow(
      'Run `till sync` for the target of this environment.',
    )
  })

  it('reads Deno.env when it is there', () => {
    vi.stubGlobal('Deno', {
      env: { toObject: () => ({ STRIPE_SECRET_KEY: 'd', STRIPE_PUBLISHABLE_KEY: 'pd' }) },
    })
    expect(tillEnv(manifest).STRIPE_SECRET_KEY).toBe('d')
  })

  it('throws when the runtime has no env', () => {
    vi.stubGlobal('process', undefined)
    let message = ''
    try {
      tillEnv(manifest)
    } catch (e) {
      message = (e as Error).message
    }
    vi.unstubAllGlobals()
    expect(message).toBe('Till: give the bindings of the Worker to tillEnv(manifest, bindings)')
  })
})

describe('injectPublic', () => {
  it('drops the content length and keeps the status in a text replace', async () => {
    const response = new Response(page, {
      status: 203,
      statusText: 'Odd',
      headers: { 'content-type': 'text/html', 'content-length': String(page.length) },
    })
    const out = await injectPublic(response, manifest, tillEnv(manifest, bindings()))
    expect(out.headers.has('content-length')).toBe(false)
    expect(out.status).toBe(203)
    expect(out.statusText).toBe('Odd')
  })

  it('fills the tag with a text replace off Workers', async () => {
    const env = tillEnv(manifest, bindings())
    expect(publicValues(manifest, env)).toEqual({
      STRIPE_PUBLISHABLE_KEY: 'pk_live_1',
      CHECKOUT_MODE: 'hosted',
    })
    const response = await injectPublic(
      new Response(page, { headers: { 'content-type': 'text/html' } }),
      manifest,
      env,
    )
    const html = await response.text()
    expect(html).toContain('{"STRIPE_PUBLISHABLE_KEY":"pk_live_1","CHECKOUT_MODE":"hosted"}')
    expect(html).not.toContain('sk_live')
  })

  it('uses HTMLRewriter on Workers', async () => {
    const seen: string[] = []
    ;(globalThis as Record<string, unknown>).HTMLRewriter = class {
      selector = ''
      handler:
        { element(e: { setInnerContent(c: string, o: { html: boolean }): void }): void } | undefined
      on(selector: string, handler: NonNullable<this['handler']>) {
        this.selector = selector
        this.handler = handler
        return this
      }
      transform(response: Response) {
        seen.push(this.selector)
        let content = ''
        this.handler!.element({ setInnerContent: c => (content = c) })
        return new Response(content, response)
      }
    }
    const env = tillEnv(manifest, bindings())
    const response = await injectPublic(
      new Response(page, { headers: { 'content-type': 'text/html' } }),
      manifest,
      env,
    )
    expect(seen).toEqual(['script#till-public'])
    expect(await response.text()).toBe(
      '{"STRIPE_PUBLISHABLE_KEY":"pk_live_1","CHECKOUT_MODE":"hosted"}',
    )
  })

  it('leaves a response that is not HTML', async () => {
    const env = tillEnv(manifest, bindings())
    const original = new Response('{}', { headers: { 'content-type': 'application/json' } })
    expect(await injectPublic(original, manifest, env)).toBe(original)
  })
})
