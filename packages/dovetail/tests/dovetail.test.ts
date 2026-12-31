import { describe, expect, it } from 'vitest'

import type { Provider, Reference } from '@till-ts/core'
import { parseManifest } from '@till-ts/core/manifest'

import type { LivePublisher, TillDocument } from '../src/index.js'
import {
  TillLeakError,
  assertSafe,
  configDocument,
  createWatcher,
  httpPublisher,
  noticeDocument,
  parseConfig,
  parseNotice,
  postgrestPublisher,
  tillPublishHandler,
} from '../src/index.js'

const YAML = `
version: 1
environments:
  production: {}
keys:
  STRIPE_SECRET_KEY:
    kind: secret
    production: aws-sm://acme/app#stripe
  WEB_CONCURRENCY:
    kind: server
    type: int
    production: aws-sm://acme/app#web
  CHECKOUT_MODE:
    kind: public
    type: enum
    values: [hosted, embedded]
    production: aws-sm://acme/app#mode
  SAMPLE_RATE:
    kind: public
    type: number
    default: 0.25
`

const SECRET = 'sk_live_51HxSECRETVALUE'

/** A store that we can change between polls. */
function store() {
  const data: Record<string, { value: string; version: string }> = {
    'aws-sm://acme/app#stripe': { value: SECRET, version: 's1' },
    'aws-sm://acme/app#web': { value: '4', version: 'w1' },
    'aws-sm://acme/app#mode': { value: 'hosted', version: 'm1' },
  }
  const reads: string[][] = []
  const provider: Provider = {
    scheme: 'aws-sm',
    name: 'fake',
    async resolve(refs: Reference[]) {
      reads.push(refs.map(r => r.raw))
      return new Map(refs.map(r => [r.raw, { ok: true as const, ...data[r.raw]! }]))
    },
    async describe(refs: Reference[]) {
      return new Map(refs.map(r => [r.raw, { ok: true as const, version: data[r.raw]!.version }]))
    },
  }
  return { data, reads, provider }
}

function recorder() {
  const sent: { room: string; doc: TillDocument }[] = []
  const publisher: LivePublisher = {
    async publishConfig(env, doc) {
      sent.push({ room: `till/${env}`, doc })
    },
    async publishNotice(env, doc) {
      sent.push({ room: `till/${env}/servers`, doc })
    },
  }
  return { sent, publisher }
}

function setup() {
  const parsed = parseManifest(YAML)
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  const s = store()
  const r = recorder()
  const changes: string[][] = []
  const watcher = createWatcher({
    manifest: parsed.manifest,
    environment: parsed.manifest.environments[0]!,
    providers: { 'aws-sm': s.provider },
    context: { environment: 'production', env: {} },
    publisher: r.publisher,
    onChange: c => void changes.push(c.map(x => x.key)),
    now: () => new Date('2026-12-04T10:00:00Z'),
  })
  return { ...s, ...r, watcher, changes }
}

describe('the watcher', () => {
  it('publishes the public config on the first poll, and reads only public values', async () => {
    const { watcher, sent, reads } = setup()
    expect(await watcher.poll()).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.room).toBe('till/production')
    expect(sent[0]!.doc.data.attributes).toMatchObject({
      values: { CHECKOUT_MODE: 'hosted', SAMPLE_RATE: 0.25 },
    })
    expect(reads.flat()).toEqual(['aws-sm://acme/app#mode'])
  })

  it('sends only a notice when a secret changes', async () => {
    const { watcher, sent, data, changes } = setup()
    await watcher.poll()
    data['aws-sm://acme/app#stripe'] = { value: 'sk_live_51HxNEWSECRET', version: 's2' }
    const result = await watcher.poll()
    expect(result.map(c => c.key)).toEqual(['STRIPE_SECRET_KEY'])
    expect(sent.slice(1)).toEqual([
      {
        room: 'till/production/servers',
        doc: {
          data: {
            type: 'till-notice',
            id: expect.any(String),
            attributes: {
              key: 'STRIPE_SECRET_KEY',
              kind: 'secret',
              environment: 'production',
              version: 's2',
              changedAt: '2026-12-04T10:00:00.000Z',
            },
          },
        },
      },
    ])
    expect(changes).toEqual([['STRIPE_SECRET_KEY']])
  })

  it('sends the config and a notice when a public key changes', async () => {
    const { watcher, sent, data } = setup()
    await watcher.poll()
    data['aws-sm://acme/app#mode'] = { value: 'embedded', version: 'm2' }
    await watcher.poll()
    expect(sent.slice(1).map(s => s.room)).toEqual(['till/production', 'till/production/servers'])
    expect(parseConfig(sent[1]!.doc)?.values).toEqual({
      CHECKOUT_MODE: 'embedded',
      SAMPLE_RATE: 0.25,
    })
  })

  it('never puts a secret or server value in a message, for each kind of change', async () => {
    const { watcher, sent, data } = setup()
    await watcher.poll()
    data['aws-sm://acme/app#stripe'] = { value: 'sk_live_51HxOTHERSECRET', version: 's3' }
    data['aws-sm://acme/app#web'] = { value: '16', version: 'w2' }
    data['aws-sm://acme/app#mode'] = { value: 'embedded', version: 'm3' }
    await watcher.poll()
    const wire = JSON.stringify(sent)
    for (const value of [SECRET, 'sk_live_51HxOTHERSECRET', '"16"', ':16', ':4,'])
      expect(wire).not.toContain(value)
    for (const { doc } of sent)
      expect(() => assertSafe(doc, new Set(['CHECKOUT_MODE', 'SAMPLE_RATE']))).not.toThrow()
  })
})

describe('assertSafe', () => {
  it('stops a config with a key that is not public, and a notice with a value', () => {
    expect(() =>
      assertSafe(configDocument('production', { STRIPE_SECRET_KEY: 'x' }, 'v'), new Set(['A'])),
    ).toThrow(TillLeakError)
    const notice = noticeDocument(
      { key: 'A', kind: 'secret', environment: 'p', version: '1', changedAt: 'now' },
      'id',
    )
    ;(notice.data.attributes as unknown as Record<string, string>).value = 'leak'
    expect(() => assertSafe(notice, new Set())).toThrow(TillLeakError)
  })
})

function fakeFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(null, { status })
  }) as typeof globalThis.fetch
  return { calls, fetch }
}

describe('the publishers', () => {
  it('posts the room and the document to a Dovetail server or the Rails endpoint', async () => {
    const http = fakeFetch(204)
    const doc = configDocument('production', { A: 1 }, 'v1')
    await httpPublisher({
      url: 'wss://live.acme.test/dovetail/',
      token: 't',
      fetch: http.fetch,
    }).publishConfig('production', doc)
    expect(http.calls[0]!.url).toBe('https://live.acme.test/dovetail/till/publish')
    expect(JSON.parse(http.calls[0]!.init.body as string)).toEqual({
      room: 'till/production',
      document: doc,
    })
    expect((http.calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer t')
  })

  it('upserts the config row and inserts the notice row in Supabase', async () => {
    const http = fakeFetch(201)
    const p = postgrestPublisher({
      url: 'https://abc.supabase.co',
      token: 'service',
      flavor: 'supabase',
      fetch: http.fetch,
    })
    await p.publishConfig('production', configDocument('production', { A: 1 }, 'v1'))
    await p.publishNotice(
      'production',
      noticeDocument(
        { key: 'A', kind: 'public', environment: 'production', version: '2', changedAt: 't' },
        'n1',
      ),
    )
    expect(http.calls.map(c => c.url)).toEqual([
      'https://abc.supabase.co/rest/v1/till_public_config',
      'https://abc.supabase.co/rest/v1/till_notice',
    ])
    expect((http.calls[0]!.init.headers as Record<string, string>).Prefer).toContain(
      'merge-duplicates',
    )
    expect(JSON.parse(http.calls[0]!.init.body as string)).toEqual({
      environment: 'production',
      values: { A: 1 },
      version: 'v1',
      updated_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    })
    expect(JSON.parse(http.calls[1]!.init.body as string)).toEqual({
      id: 'n1',
      environment: 'production',
      key: 'A',
      kind: 'public',
      version: '2',
      changed_at: 't',
    })
  })

  it('throws on an error answer', async () => {
    const http = fakeFetch(500)
    await expect(
      httpPublisher({ url: 'https://x', fetch: http.fetch }).publishConfig(
        'p',
        configDocument('p', {}, 'v'),
      ),
    ).rejects.toThrow('500')
  })
})

describe('the publish handler (server side)', () => {
  const broadcasts: { room: string; doc: TillDocument }[] = []
  const handler = tillPublishHandler({
    token: 'secret-token',
    broadcast: (room, doc) => void broadcasts.push({ room, doc }),
  })
  const post = (body: unknown, token = 'secret-token') =>
    handler(
      new Request('https://x/till/publish', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
    )

  it('broadcasts a checked message', async () => {
    const doc = configDocument('production', { A: 1 }, 'v')
    expect((await post({ room: 'till/production', document: doc })).status).toBe(204)
    expect(broadcasts).toEqual([{ room: 'till/production', doc }])
  })

  it('refuses a bad token, a bad room and a notice with a value', async () => {
    expect((await post({}, 'nope')).status).toBe(401)
    expect((await post({ room: 'other', document: configDocument('p', {}, 'v') })).status).toBe(400)
    const notice = noticeDocument({
      key: 'A',
      kind: 'secret',
      environment: 'p',
      version: '1',
      changedAt: 't',
    })
    expect((await post({ room: 'till/p', document: notice })).status).toBe(400)
    ;(notice.data.attributes as unknown as Record<string, string>).value = 'leak'
    expect((await post({ room: 'till/p/servers', document: notice })).status).toBe(400)
  })

  it('refuses a method that is not POST and a body that is not JSON', async () => {
    const get = new Request('https://x/till/publish', { method: 'GET' })
    expect((await handler(get)).status).toBe(405)
    const bad = new Request('https://x/till/publish', {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token' },
      body: 'not json',
    })
    expect((await handler(bad)).status).toBe(400)
  })

  it('refuses a config document on a notice room and a room with no document', async () => {
    const config = configDocument('p', {}, 'v')
    expect((await post({ room: 'till/p/servers', document: config })).status).toBe(400)
    expect((await post({ room: 'till/p' })).status).toBe(400)
    expect((await post({ room: 5, document: config })).status).toBe(400)
  })

  it('broadcasts a checked notice on the servers room', async () => {
    const notice = noticeDocument({
      key: 'A',
      kind: 'secret',
      environment: 'p',
      version: '1',
      changedAt: 't',
    })
    expect((await post({ room: 'till/p/servers', document: notice })).status).toBe(204)
    expect(broadcasts.at(-1)).toEqual({ room: 'till/p/servers', doc: notice })
  })

  it('parses notices for the servers', () => {
    const notice = noticeDocument({
      key: 'A',
      kind: 'secret',
      environment: 'p',
      version: '1',
      changedAt: 't',
    })
    expect(parseNotice(notice)).toMatchObject({ key: 'A', version: '1' })
    expect(parseNotice({ data: { type: 'other' } })).toBeNull()
  })
})
