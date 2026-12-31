import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'

import { describe, expect, it, vi } from 'vitest'

import type { Provider, Reference } from '@till-ts/core'
import {
  defineManifest,
  int,
  json,
  oneOf,
  publicKey,
  secret,
  server,
  storeError,
  string,
  url,
} from '@till-ts/core'
import { noticeDocument } from '@till-ts/dovetail'

import {
  TillMissingKeysError,
  TillStoreError,
  injectPublic,
  injectPublicResponse,
  load,
  publicValues,
  tillPublicJson,
  type LoadOptions,
} from '../src/index.js'
import { sendIndex, tillPublic as expressPublic } from '../src/express.js'
import { tillPublic as fastifyPublic } from '../src/fastify.js'
import { tillPublic as honoPublic } from '../src/hono.js'
import { TillPublicMiddleware } from '../src/nestjs.js'

const manifest = defineManifest({
  DATABASE_URL: secret(url),
  STRIPE_SECRET_KEY: secret(string),
  STRIPE_PUBLISHABLE_KEY: publicKey(string),
  CHECKOUT_MODE: publicKey(oneOf(['hosted', 'embedded']), 'hosted'),
  WEB_CONCURRENCY: server(int, 2),
})

const YAML = `version: 1
environments:
  development: { local: true }
  production: {}
keys:
  DATABASE_URL:
    kind: secret
    type: url
    development: literal:postgres://localhost/dev
    production: aws-sm://acme/app#database
  STRIPE_SECRET_KEY:
    kind: secret
    development: literal:sk_test_local
    production: aws-sm://acme/app#stripe
  STRIPE_PUBLISHABLE_KEY:
    kind: public
    development: pk_test_local
    production: aws-sm://acme/app#pk
  CHECKOUT_MODE:
    kind: public
    type: enum
    values: [hosted, embedded]
    default: hosted
  WEB_CONCURRENCY:
    kind: server
    type: int
    default: 2
`

const SOURCE = {
  TILL_RUN: '1',
  TILL_ENV: 'production',
  DATABASE_URL: 'postgres://u:p@db/app',
  STRIPE_SECRET_KEY: 'sk_live_abcdefghijkl',
  STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
  WEB_CONCURRENCY: '8',
}

function store(data: Record<string, { value: string; version: string }>) {
  const calls = { resolve: [] as string[][], describe: 0 }
  const provider: Provider = {
    scheme: 'aws-sm',
    name: 'AWS Secrets Manager',
    async resolve(refs: Reference[]) {
      calls.resolve.push(refs.map(r => r.raw))
      return new Map(
        refs.map(r => [
          r.raw,
          data[r.raw]
            ? { ok: true as const, ...data[r.raw]! }
            : { ok: false as const, error: storeError('access_denied', `${r.raw}: access denied`) },
        ]),
      )
    },
    async describe(refs: Reference[]) {
      calls.describe++
      return new Map(
        refs.map(r => [
          r.raw,
          data[r.raw]
            ? { ok: true as const, version: data[r.raw]!.version }
            : { ok: false as const, error: storeError('not_found', 'x') },
        ]),
      )
    },
  }
  return { provider, calls, data }
}

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
  writeFileSync(join(dir, 'till.yml'), YAML)
  return dir
}

const prodStore = () =>
  store({
    'aws-sm://acme/app#database': { value: 'postgres://u:p@db/app', version: 'v1' },
    'aws-sm://acme/app#stripe': { value: 'sk_live_abcdefghijkl', version: 'v1' },
    'aws-sm://acme/app#pk': { value: 'pk_live_123', version: 'v1' },
  })

describe('load() under till run', () => {
  it('reads the env vars, typed', async () => {
    const env = await load(manifest, { source: SOURCE, cwd: project() })
    expect(env.source).toBe('env')
    expect(env.environment).toBe('production')
    expect(env.STRIPE_SECRET_KEY).toBe('sk_live_abcdefghijkl')
    expect(env.WEB_CONCURRENCY).toBe(8)
    expect(env.CHECKOUT_MODE).toBe('hosted')
  })

  it('throws TillMissingKeysError with each problem, and no value', async () => {
    const error = await load(manifest, {
      source: {
        TILL_RUN: '1',
        TILL_ENV: 'production',
        WEB_CONCURRENCY: 'many',
        STRIPE_SECRET_KEY: 'sk_live_abcdefghijkl',
      },
    }).catch(e => e)
    expect(error).toBeInstanceOf(TillMissingKeysError)
    expect(error.message).toContain('2 keys are missing, 1 key is not valid for production')
    expect(error.message).toContain('DATABASE_URL')
    expect(error.message).toContain('WEB_CONCURRENCY')
    expect(error.message).not.toContain('sk_live')
  })

  it('shows no value in inspect or JSON', async () => {
    const env = await load(manifest, { source: SOURCE })
    expect(inspect(env)).toBe('TillEnv(production, 5 keys)')
    expect(JSON.stringify(env)).not.toContain('sk_live')
    expect(Object.keys(env)).toEqual(manifest.names)
  })

  it('is read-only', async () => {
    const env = await load(manifest, { source: SOURCE })
    expect(() => {
      ;(env as unknown as Record<string, unknown>).STRIPE_SECRET_KEY = 'x'
    }).toThrow()
  })

  it('logs the boot line when asked', async () => {
    const lines: string[] = []
    await load(manifest, { source: SOURCE, log: line => lines.push(line) })
    expect(lines).toEqual(['Till: 5 keys present in the env, types valid (production)'])
  })

  it('chooses the first local environment when TILL_ENV is not set', async () => {
    const env = await load(manifest, { source: { ...SOURCE, TILL_ENV: undefined }, cwd: project() })
    expect(env.environment).toBe('development')
  })
})

describe('load() from the stores', () => {
  it('reads the stores, with no env var', async () => {
    const aws = prodStore()
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
    })
    expect(env.source).toBe('stores')
    expect(env.DATABASE_URL).toBe('postgres://u:p@db/app')
    expect(env.WEB_CONCURRENCY).toBe(2)
    expect(aws.calls.resolve).toHaveLength(1)
  })

  it('throws TillStoreError with the store message, and no value', async () => {
    const aws = store({
      'aws-sm://acme/app#database': { value: 'postgres://u:p@db/app', version: 'v1' },
    })
    const error = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
    }).catch(e => e)
    expect(error).toBeInstanceOf(TillStoreError)
    expect(error.message).toContain('2 keys cannot be read for production')
    expect(error.message).toMatch(
      /STRIPE_SECRET_KEY +secret {2}aws-sm:\/\/acme\/app#stripe: access denied/,
    )
    expect(error.message).not.toContain('postgres://u:p')
  })

  it('reads a key again on a notice, and calls the change listeners', async () => {
    const aws = prodStore()
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
    })
    const seen: string[][] = []
    env.on('change', changes => seen.push(changes.map(c => c.key)))
    aws.data['aws-sm://acme/app#stripe'] = { value: 'sk_live_rotated000000', version: 'v2' }

    const notice = noticeDocument({
      key: 'STRIPE_SECRET_KEY',
      kind: 'secret',
      environment: 'production',
      version: 'v2',
      changedAt: '2026-12-04T00:00:00Z',
    })
    expect(await env.applyNotice(notice)).toEqual([
      { key: 'STRIPE_SECRET_KEY', kind: 'secret', version: 'v2' },
    ])
    expect(env.STRIPE_SECRET_KEY).toBe('sk_live_rotated000000')
    expect(seen).toEqual([['STRIPE_SECRET_KEY']])
    expect(aws.calls.resolve.at(-1)).toEqual(['aws-sm://acme/app#stripe'])

    // The same notice again, a notice for another environment, and a message that is not a notice.
    expect(await env.applyNotice(notice)).toEqual([])
    expect(
      await env.applyNotice(
        noticeDocument({
          key: 'STRIPE_SECRET_KEY',
          kind: 'secret',
          environment: 'staging',
          version: 'v3',
          changedAt: '2026-12-04T00:00:00Z',
        }),
      ),
    ).toEqual([])
    expect(await env.applyNotice({ hello: 1 })).toEqual([])
    expect(seen).toHaveLength(1)
  })

  it('reads changed versions with watch', async () => {
    const aws = prodStore()
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
      watch: { interval: 5 },
    })
    const changed = new Promise<string[]>(resolve =>
      env.on('change', c => resolve(c.map(x => x.key))),
    )
    aws.data['aws-sm://acme/app#pk'] = { value: 'pk_live_456', version: 'v2' }
    expect(await changed).toEqual(['STRIPE_PUBLISHABLE_KEY'])
    expect(env.STRIPE_PUBLISHABLE_KEY).toBe('pk_live_456')
    env.close()
  })

  it('says which package to install for a store', async () => {
    const dir = project()
    writeFileSync(join(dir, 'till.yml'), YAML.replaceAll('aws-sm://acme/app#', 'azure-kv://acme/'))
    // The workspace has the package, so the test makes its import fail.
    vi.doMock('@till-ts/azure', () => {
      throw new Error('Cannot find package')
    })
    try {
      const error = await load(manifest, { env: 'production', source: {}, cwd: dir }).catch(e => e)
      expect(error.message).toBe(
        'Till: production reads azure-kv:// references. Install @till-ts/azure, or run the app under `till run`.',
      )
    } finally {
      vi.doUnmock('@till-ts/azure')
    }
  })
})

describe('load() errors and refresh', () => {
  it('needs a till.yml in stores mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
    const error = await load(manifest, { mode: 'stores', source: {}, cwd: dir }).catch(e => e)
    expect(error.message).toBe(
      'Till: no till.yml found. Give manifestPath, or run the app under `till run`.',
    )
  })

  it('names each problem of a till.yml that is not valid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
    writeFileSync(join(dir, 'till.yml'), 'version: 1\n')
    const error = await load(manifest, { mode: 'stores', source: {}, cwd: dir }).catch(e => e)
    expect(error.message).toMatch(/^Till: .*till\.yml is not valid:\n {2}\S+ {2}/)
  })

  it('says when the environment is not in till.yml', async () => {
    const error = await load(manifest, {
      env: 'nowhere',
      mode: 'stores',
      source: {},
      cwd: project(),
      providers: {},
    }).catch(e => e)
    expect(error.message).toMatch(/^Till: .*nowhere/)
  })

  it('finds till.yml in a parent directory, and at a given path', async () => {
    const dir = project()
    const deep = join(dir, 'a', 'b')
    mkdirSync(deep, { recursive: true })
    const aws = prodStore()
    const providers = { 'aws-sm': aws.provider }
    const parent = await load(manifest, { env: 'production', source: {}, cwd: deep, providers })
    expect(parent.source).toBe('stores')
    const given = await load(manifest, {
      env: 'production',
      source: {},
      // No parent of this directory has a till.yml.
      cwd: mkdtempSync(join(tmpdir(), 'till-node-')),
      manifestPath: join(dir, 'till.yml'),
      providers,
    })
    expect(given.source).toBe('stores')
  })

  it('reads the env vars again in env mode, and keeps unknown keys out', async () => {
    const source: Record<string, string | undefined> = { ...SOURCE }
    const env = await load(manifest, { source })
    const seen: string[][] = []
    env.on('change', changes => seen.push(changes.map(c => c.key)))
    expect(await env.refresh(['NOT_A_KEY'])).toEqual([])
    expect(await env.refresh()).toEqual([])
    source.WEB_CONCURRENCY = '9'
    expect(await env.refresh()).toEqual([
      { key: 'WEB_CONCURRENCY', kind: 'server', version: undefined },
    ])
    expect(env.WEB_CONCURRENCY).toBe(9)
    expect(seen).toEqual([['WEB_CONCURRENCY']])
  })

  it('keeps the old values when a store fails during watch, and reads again later', async () => {
    const aws = prodStore()
    const describe = aws.provider.describe.bind(aws.provider)
    let failures = 1
    aws.provider.describe = async (refs, context) => {
      if (failures-- > 0) throw new Error('no answer')
      return describe(refs, context)
    }
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
      watch: { interval: 5 },
    })
    const changed = new Promise<string[]>(resolve =>
      env.on('change', c => resolve(c.map(x => x.key))),
    )
    aws.data['aws-sm://acme/app#pk'] = { value: 'pk_live_789', version: 'v3' }
    expect(await changed).toEqual(['STRIPE_PUBLISHABLE_KEY'])
    expect(failures).toBeLessThan(1)
    env.close()
  })

  it('does not read a store for a key that is not in the manifest', async () => {
    const aws = prodStore()
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
    })
    const reads = aws.calls.resolve.length
    expect(await env.refresh(['NOT_A_KEY'])).toEqual([])
    expect(aws.calls.resolve).toHaveLength(reads)
  })
})

describe('load() names where the values came from', () => {
  const small = defineManifest({
    NEEDED: secret(string),
    MAYBE: server(string, undefined, { optional: true }),
  })
  const smallYaml = `version: 1
environments: { local: { local: true }, prod: {} }
keys:
  NEEDED: { kind: secret, local: a }
  MAYBE: { kind: server, optional: true }
`.replace('local: a }', 'local: a, prod: aws-sm://x }')

  function smallProject() {
    const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
    writeFileSync(join(dir, 'till.yml'), smallYaml)
    return dir
  }

  it('chooses the env option, then TILL_ENV, then the first local one, then development', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'till-node-'))
    const environment = async (options: Parameters<typeof load>[1]) =>
      (await load(small, { mode: 'env', ...options })).environment
    const source = { NEEDED: 'a', TILL_ENV: 'from-env' }
    expect(await environment({ env: 'given', source, cwd: smallProject() })).toBe('given')
    expect(await environment({ source, cwd: smallProject() })).toBe('from-env')
    expect(await environment({ source: { NEEDED: 'a' }, cwd: smallProject() })).toBe('local')
    expect(await environment({ source: { NEEDED: 'a' }, cwd: empty })).toBe('development')
  })

  it('counts the keys with a value in the boot line of the stores', async () => {
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    const dir = smallProject()
    // TILL_MANIFEST gives the path, and the search does not start in the directory.
    const source = { TILL_MANIFEST: join(dir, 'till.yml') }
    const env = await load(small, { source, cwd: tmpdir(), log })
    expect([env.source, env.environment]).toEqual(['stores', 'local'])
    expect(lines).toEqual(['Till: 1 key present from the stores, types valid (local)'])
  })

  it('gives the hint for each source when a key is missing', async () => {
    const message = async (options: Parameters<typeof load>[1]) =>
      load(defineManifest({ ...small.keys, OTHER: secret(string) }), options).then(
        () => '',
        (e: Error) => e.message,
      )
    expect(await message({ source: {}, cwd: smallProject() })).toMatch(
      /for local\n {2}OTHER .*\nRun `till check -e local`\.$/,
    )
    expect(await message({ mode: 'env', env: 'x', source: { NEEDED: 'a' } })).toMatch(
      /for x\n {2}OTHER .*\nRun the app under `till run`, or set the env vars\.$/,
    )
  })

  it('reads nothing for an unknown key, and gives the hint again when a refresh fails', async () => {
    const source: Record<string, string | undefined> = { NEEDED: 'a' }
    const env = await load(small, { mode: 'env', env: 'x', source })
    source.NEEDED = undefined
    expect(await env.refresh(['NOT_A_KEY'])).toEqual([])
    await expect(env.refresh(['NOT_A_KEY', 'NEEDED'])).rejects.toThrow(
      /1 key is missing for x\n.*\nRun the app under `till run`/,
    )
    source.NEEDED = 'b'
    expect((await env.refresh(['NOT_A_KEY', 'NEEDED'])).map(c => c.key)).toEqual(['NEEDED'])
  })
})

describe('a store value that does not have its type', () => {
  const typed = defineManifest({ PORT: server(int, 80), NAME: server(string) })
  const yaml = `version: 1
environments: { prod: {} }
keys:
  PORT: { kind: server, type: int, default: 80, prod: 'aws-sm://port' }
  NAME: { kind: server, prod: 'aws-sm://name' }
`
  const start = async (port: string, options: LoadOptions = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
    writeFileSync(join(dir, 'till.yml'), yaml)
    const aws = store({
      'aws-sm://port': { value: port, version: 'v1' },
      'aws-sm://name': { value: 'a', version: 'v1' },
    })
    const env = load(typed, {
      env: 'prod',
      source: {},
      cwd: dir,
      providers: { 'aws-sm': aws.provider },
      ...options,
    })
    return { aws, env }
  }

  it('stops load, and does not become the default', async () => {
    const error = await (await start('sk_not_a_port')).env.catch(e => e)
    expect(error).toBeInstanceOf(TillMissingKeysError)
    expect(error.message).toContain('1 key is not valid for prod')
    expect(error.message).toContain('int: the value is not an integer')
    expect(error.message).not.toContain('sk_not_a_port')
  })

  it('stops a refresh, and keeps the old value', async () => {
    const { aws, env: loading } = await start('8080')
    const env = await loading
    aws.data['aws-sm://port'] = { value: 'bad', version: 'v2' }
    await expect(env.refresh(['PORT'])).rejects.toThrow('1 key is not valid')
    expect(env.PORT).toBe(8080)
    aws.data['aws-sm://port'] = { value: '9090', version: 'v2' }
    expect((await env.refresh(['PORT'])).map(c => c.key)).toEqual(['PORT'])
    expect(env.PORT).toBe(9090)
  })

  it.each([
    ['has a value of the wrong type', { value: 'bad', version: 'v2' }],
    // The store describes the key, but it does not give the value.
    ['cannot be read', { value: undefined as unknown as string, version: 'v2' }],
  ])('does not stop the watch of the other keys when one key %s', async (_case, port) => {
    const { aws, env: loading } = await start('8080', { watch: { interval: 5 } })
    const env = await loading
    const changed = new Promise<string[]>(resolve =>
      env.on('change', c => resolve(c.map(x => x.key))),
    )
    if (port.value === undefined) {
      const { resolve } = aws.provider
      aws.provider.resolve = async (refs, context) => {
        const found = await resolve(refs, context)
        if (found.has('aws-sm://port'))
          found.set('aws-sm://port', { ok: false, error: storeError('access_denied', 'x') })
        return found
      }
    }
    aws.data['aws-sm://port'] = port
    aws.data['aws-sm://name'] = { value: 'b', version: 'v2' }
    expect(await changed).toEqual(['NAME'])
    expect([env.NAME, env.PORT]).toEqual(['b', 8080])
    env.close()
  })
})

describe('a refresh of one key', () => {
  it('keeps a json key that holds a string', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-node-'))
    writeFileSync(
      join(dir, 'till.yml'),
      `version: 1
environments: { prod: {} }
keys:
  THEME: { kind: public, type: json, prod: '"dark"' }
  NAME: { kind: server, prod: 'aws-sm://name' }
`,
    )
    const aws = store({ 'aws-sm://name': { value: 'a', version: 'v1' } })
    const env = await load(defineManifest({ THEME: publicKey(json), NAME: server(string) }), {
      env: 'prod',
      source: {},
      cwd: dir,
      providers: { 'aws-sm': aws.provider },
    })
    aws.data['aws-sm://name'] = { value: 'b', version: 'v2' }
    expect((await env.refresh(['NAME'])).map(c => c.key)).toEqual(['NAME'])
    expect([env.THEME, env.NAME]).toEqual(['dark', 'b'])
  })
})

describe('a watch with a key that the store does not describe', () => {
  it('still reads the other keys', async () => {
    const aws = prodStore()
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
      watch: { interval: 5 },
    })
    const changed = new Promise<string[]>(resolve =>
      env.on('change', c => resolve(c.map(x => x.key))),
    )
    delete aws.data['aws-sm://acme/app#stripe']
    aws.data['aws-sm://acme/app#pk'] = { value: 'pk_live_456', version: 'v2' }
    expect(await changed).toEqual(['STRIPE_PUBLISHABLE_KEY'])
    expect(env.STRIPE_SECRET_KEY).toBe('sk_live_abcdefghijkl')
    env.close()
  })

  it('reads the value again when only describe fails', async () => {
    const aws = prodStore()
    aws.provider.describe = async refs =>
      new Map(refs.map(r => [r.raw, { ok: false, error: storeError('access_denied', 'x') }]))
    const env = await load(manifest, {
      env: 'production',
      source: {},
      cwd: project(),
      providers: { 'aws-sm': aws.provider },
      watch: { interval: 5 },
    })
    const changed = new Promise<string[]>(resolve =>
      env.on('change', c => resolve(c.map(x => x.key))),
    )
    aws.data['aws-sm://acme/app#pk'] = { value: 'pk_live_456', version: 'v2' }
    expect(await changed).toEqual(['STRIPE_PUBLISHABLE_KEY'])
    env.close()
  })
})

describe('the public config', () => {
  const page =
    '<html><head><script type="application/json" id="till-public"></script></head><body></body></html>'

  it('has only the public keys', async () => {
    const env = await load(manifest, { source: SOURCE })
    expect(publicValues(env)).toEqual({
      STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
      CHECKOUT_MODE: 'hosted',
    })
    expect(tillPublicJson(env)).toBe(
      '{"STRIPE_PUBLISHABLE_KEY":"pk_live_123","CHECKOUT_MODE":"hosted"}',
    )
    const html = injectPublic(page, env)
    expect(html).toContain(
      'id="till-public">{"STRIPE_PUBLISHABLE_KEY":"pk_live_123","CHECKOUT_MODE":"hosted"}</script>',
    )
    expect(html).not.toContain('sk_live')
  })

  it('needs the env that load() gives', () => {
    expect(() => publicValues({})).toThrow(TypeError)
  })

  it('fills the tag in Express res.send, and nothing else', async () => {
    const env = await load(manifest, { source: SOURCE })
    const sent: unknown[] = []
    const response = { send: (body?: unknown) => sent.push(body), setHeader: () => undefined }
    expressPublic(env)({}, response, () => undefined)
    response.send(page)
    response.send('<p>no tag</p>')
    response.send({ json: true })
    expect(String(sent[0])).toContain('pk_live_123')
    expect(sent[1]).toBe('<p>no tag</p>')
    expect(sent[2]).toEqual({ json: true })
  })

  it('sends index.html with sendIndex', async () => {
    const env = await load(manifest, { source: SOURCE })
    const file = join(project(), 'index.html')
    writeFileSync(file, page)
    const headers: Record<string, string> = {}
    let body = ''
    await sendIndex(env, file)(
      {},
      { send: b => (body = String(b)), setHeader: (n, v) => (headers[n] = v) },
      e => {
        throw e
      },
    )
    expect(body).toContain('pk_live_123')
    expect(headers['Cache-Control']).toBe('no-cache')
  })

  it('fills the tag in a Fastify onSend hook', async () => {
    const env = await load(manifest, { source: SOURCE })
    let hook: ((r: unknown, reply: unknown, payload: unknown) => Promise<unknown>) | undefined
    const plugin = fastifyPublic(env)
    expect((plugin as unknown as Record<symbol, unknown>)[Symbol.for('skip-override')]).toBe(true)
    await plugin({ addHook: (_name, fn) => (hook = fn as typeof hook) })
    const reply = (type: string) => ({ getHeader: () => type, removeHeader: () => undefined })
    expect(String(await hook!({}, reply('text/html; charset=utf-8'), page))).toContain(
      'pk_live_123',
    )
    expect(await hook!({}, reply('application/json'), page)).toBe(page)
  })

  it('fills the tag in a Hono response', async () => {
    const env = await load(manifest, { source: SOURCE })
    const c = {
      res: new Response(page, { headers: { 'content-type': 'text/html', 'content-length': '10' } }),
    }
    await honoPublic(env)(c, async () => undefined)
    expect(await c.res.text()).toContain('pk_live_123')
    expect(c.res.headers.get('content-length')).toBeNull()
    const json = await injectPublicResponse(
      new Response('{}', { headers: { 'content-type': 'application/json' } }),
      env,
    )
    expect(await json.text()).toBe('{}')
  })

  it('does not give the old length of the page to Hono', async () => {
    const env = await load(manifest, { source: SOURCE })
    // The setter of the Hono context copies the headers of the response that it replaces.
    let current: Response | undefined = new Response(page, {
      headers: { 'content-type': 'text/html', 'content-length': String(page.length) },
    })
    const c = {
      get res(): Response {
        return current!
      },
      set res(next: Response | undefined) {
        if (current && next)
          for (const [name, value] of current.headers)
            if (name !== 'content-type') next.headers.set(name, value)
        current = next
      },
    }
    await honoPublic(env)(c as { res: Response }, async () => undefined)
    expect(c.res.headers.get('content-length')).toBeNull()
    expect(await c.res.text()).toContain('pk_live_123')
  })

  it('gives back a response with no body', async () => {
    const env = await load(manifest, { source: SOURCE })
    const response = new Response(null, {
      status: 304,
      headers: { 'content-type': 'text/html' },
    })
    expect(await injectPublicResponse(response, env)).toBe(response)
  })

  it('gives a NestJS middleware class', async () => {
    const env = await load(manifest, { source: SOURCE })
    const Middleware = TillPublicMiddleware(env)
    const sent: unknown[] = []
    const response = { send: (b?: unknown) => sent.push(b), setHeader: () => undefined }
    new Middleware().use({}, response, () => undefined)
    response.send(page)
    expect(String(sent[0])).toContain('pk_live_123')
  })
})
