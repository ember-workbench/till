import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ResolvedConfig } from 'vite'
import { build, createServer, createLogger } from 'vite'
import { describe, expect, it } from 'vitest'

import { findEnvReads, publicFromEnv, till } from '../src/index.js'

const YAML = `version: 1
environments:
  development: { local: true }
keys:
  MAILGUN_KEY:
    kind: secret
    optional: true
  STRIPE_SECRET_KEY:
    kind: secret
    development: literal:sk_test_local_value
  STRIPE_PUBLISHABLE_KEY:
    kind: public
    development: pk_test_local
  CHECKOUT_MODE:
    kind: public
    type: enum
    values: [hosted, embedded]
    default: hosted
  MAX_ITEMS:
    kind: public
    type: int
    optional: true
  WEB_CONCURRENCY:
    kind: server
    type: int
    default: 2
`

const SOURCE = {
  STRIPE_SECRET_KEY: 'sk_live_abcdefghijkl',
  STRIPE_PUBLISHABLE_KEY: 'pk_live_123',
  MAX_ITEMS: '4',
}

function app(main: string) {
  const root = mkdtempSync(join(tmpdir(), 'till-vite-'))
  writeFileSync(join(root, 'till.yml'), YAML)
  writeFileSync(
    join(root, 'index.html'),
    '<!doctype html><html><head><title>t</title></head><body><script type="module" src="/main.js"></script></body></html>',
  )
  writeFileSync(join(root, 'main.js'), main)
  return root
}

const run = (root: string, plugin: ReturnType<typeof till>) =>
  build({
    root,
    logLevel: 'silent',
    configFile: false,
    plugins: [plugin],
    build: { outDir: 'dist', minify: false },
  })

const output = (root: string) => {
  const assets = join(root, 'dist', 'assets')
  return {
    html: readFileSync(join(root, 'dist', 'index.html'), 'utf8'),
    js: readdirSync(assets)
      .map(f => readFileSync(join(assets, f), 'utf8'))
      .join('\n'),
  }
}

describe('bake mode', () => {
  it('puts the public keys in the bundle, and no other key', async () => {
    const root = app(
      `import config from 'virtual:till/public'\ndocument.title = JSON.stringify(config)\n`,
    )
    await run(root, till({ mode: 'bake', source: SOURCE }))
    const { js } = output(root)
    expect(js).toMatch(
      /"STRIPE_PUBLISHABLE_KEY": "pk_live_123",\s+"CHECKOUT_MODE": "hosted",\s+"MAX_ITEMS": 4/,
    )
    expect(js).not.toContain('sk_live')
    expect(js).not.toContain('WEB_CONCURRENCY')
  })

  it('fails the build when a public key is missing', async () => {
    const root = app(`import config from 'virtual:till/public'\nconsole.log(config)\n`)
    await expect(run(root, till({ mode: 'bake', source: {} }))).rejects.toThrow(
      /STRIPE_PUBLISHABLE_KEY is missing/,
    )
  })
})

describe('inject mode', () => {
  it('builds one empty tag, and code that reads it', async () => {
    const root = app(
      `import config from 'virtual:till/public'\nconsole.log(config.CHECKOUT_MODE)\n`,
    )
    await run(root, till({ source: SOURCE }))
    const { html, js } = output(root)
    expect(html).toContain('<script type="application/json" id="till-public"></script>')
    expect(html).not.toContain('pk_live_123')
    expect(js).toContain('getElementById("till-public")')
    expect(js).not.toContain('pk_live_123')
  })

  it('fills the tag in the dev server', async () => {
    const root = app(`import config from 'virtual:till/public'\n`)
    const server = await createServer({
      root,
      logLevel: 'silent',
      configFile: false,
      plugins: [till({ source: SOURCE })],
      server: { middlewareMode: true },
    })
    try {
      const html = await server.transformIndexHtml(
        '/',
        readFileSync(join(root, 'index.html'), 'utf8'),
      )
      expect(html).toContain(
        'id="till-public">{"STRIPE_PUBLISHABLE_KEY":"pk_live_123","CHECKOUT_MODE":"hosted","MAX_ITEMS":4}</script>',
      )
      expect(html).not.toContain('sk_live')
    } finally {
      await server.close()
    }
  })
})

describe('guard 2: the build', () => {
  it('fails on import.meta.env or process.env of a secret or server key', async () => {
    const root = app(
      `console.log(import.meta.env.MODE)\nconst k = import.meta.env.STRIPE_SECRET_KEY\n`,
    )
    await expect(run(root, till({ source: SOURCE }))).rejects.toThrow(
      /main\.js:2:11\n {2}import\.meta\.env\.STRIPE_SECRET_KEY is kind "secret"\.\n {2}Browser code can read only public keys\./,
    )
  })

  it('finds each form of a read', () => {
    const kinds = new Map([
      ['STRIPE_SECRET_KEY', 'secret'],
      ['WEB_CONCURRENCY', 'server'],
      ['STRIPE_PUBLISHABLE_KEY', 'public'],
    ])
    const reads = findEnvReads(
      `a = process.env.WEB_CONCURRENCY\nb = import.meta.env["STRIPE_SECRET_KEY"]\nc = import.meta.env.STRIPE_PUBLISHABLE_KEY\nd = process.env.OTHER`,
      kinds,
    )
    expect(reads.map(r => [r.expression, r.kind, r.line, r.column])).toEqual([
      ['process.env.WEB_CONCURRENCY', 'server', 1, 5],
      ['import.meta.env.STRIPE_SECRET_KEY', 'secret', 2, 5],
    ])
  })

  it('finds a read with optional chaining', () => {
    const reads = findEnvReads(
      `a = import.meta.env?.KEY\nb = process.env?.["KEY"]\nc = process?.env?.KEY\nd = process?.env.KEY`,
      new Map([['KEY', 'secret']]),
    )
    expect(reads.map(r => [r.expression, r.line, r.column])).toEqual([
      ['import.meta.env.KEY', 1, 5],
      ['process.env.KEY', 2, 5],
      ['process.env.KEY', 3, 5],
      ['process.env.KEY', 4, 5],
    ])
  })

  it('looks in the inline scripts of index.html, and not in its text', async () => {
    const page = (body: string) => {
      const root = app('')
      writeFileSync(join(root, 'index.html'), `<html><head></head><body>${body}</body></html>`)
      return run(root, till({ source: SOURCE }))
    }
    await expect(
      page('<script type="module">console.log(import.meta.env.STRIPE_SECRET_KEY)</script>'),
    ).rejects.toThrow(
      /index\.html:1:13\n {2}import\.meta\.env\.STRIPE_SECRET_KEY is kind "secret"\./,
    )
    await expect(page('<p>Set process.env.STRIPE_SECRET_KEY.</p>')).resolves.toBeDefined()
  })

  it('does not look in node_modules', async () => {
    const root = app(`import { read } from 'lib'\nconsole.log(read())\n`)
    mkdirSync(join(root, 'node_modules', 'lib'), { recursive: true })
    writeFileSync(
      join(root, 'node_modules', 'lib', 'package.json'),
      '{"name":"lib","type":"module","main":"index.js"}',
    )
    writeFileSync(
      join(root, 'node_modules', 'lib', 'index.js'),
      'export const read = () => process.env.WEB_CONCURRENCY',
    )
    await expect(run(root, till({ source: SOURCE }))).resolves.toBeDefined()
  })
})

describe('guard 3: the scan', () => {
  it('fails when a secret value is in the output, and names the key, not the value', async () => {
    const root = app(`console.log(${JSON.stringify(btoa('sk_live_abcdefghijkl'))})\n`)
    const error = await run(root, till({ source: SOURCE })).then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error).toBeInstanceOf(Error)
    expect(error!.message).toMatch(
      /\[till\] scan of dist\/: 1 secret value found\n {2}STRIPE_SECRET_KEY \(secret\) in dist\/assets\/index-.*\.js, base64/,
    )
    expect(error!.message).not.toContain('sk_live')
  })

  it('passes a clean build, and can be turned off', async () => {
    const root = app(`console.log('ok')\n`)
    await expect(run(root, till({ source: SOURCE }))).resolves.toBeDefined()
    const leak = app(`console.log('sk_live_abcdefghijkl')\n`)
    await expect(run(leak, till({ source: SOURCE, scan: false }))).resolves.toBeDefined()
  })
})

describe('guard 3: the messages', () => {
  /** Runs closeBundle on a folder of files, and records the log. */
  function close(
    files: Record<string, string> | null,
    options: Parameters<typeof till>[0],
    more: { command?: 'serve'; outDir?: string } = {},
  ) {
    const root = app('')
    const outDir = more.outDir ?? 'dist'
    if (files) mkdirSync(join(root, outDir), { recursive: true })
    for (const [name, text] of Object.entries(files ?? {}))
      writeFileSync(join(root, outDir, name), text)
    const log: string[] = []
    const logger = {
      ...createLogger('silent'),
      warn: (m: string) => void log.push(`warn ${m}`),
      info: (m: string) => void log.push(`info ${m}`),
    }
    const plugin = till(options)
    const config = { root, command: more.command ?? 'build', build: { outDir }, logger }
    ;(plugin.configResolved as (c: ResolvedConfig) => void)(config as unknown as ResolvedConfig)
    let error: string | undefined
    try {
      ;(plugin.closeBundle as () => void)()
    } catch (e) {
      error = (e as Error).message
    }
    return { log, error }
  }

  it('logs a clean scan', () => {
    expect(close({ 'a.js': 'ok' }, { source: SOURCE })).toEqual({
      log: ['info [till] scan of dist/: no secret value found'],
      error: undefined,
    })
    expect(close({}, { source: SOURCE }, { outDir: '.' }).log).toEqual([
      'info [till] scan of ./: no secret value found',
    ])
  })

  it('says when there is no value to look for', () => {
    expect(close({}, { source: { WEB_CONCURRENCY: '2' } })).toEqual({
      log: [
        'warn [till] scan skipped: no secret value is in the env. Run the build under `till run` for the scan.',
      ],
      error: undefined,
    })
  })

  it('says when a value is too short', () => {
    expect(close({ 'a.js': 'short' }, { source: { STRIPE_SECRET_KEY: 'short' } }).log).toEqual([
      'warn [till] 1 secret value is shorter than 8 characters. The scan does not look for it.',
      'info [till] scan of dist/: no secret value found',
    ])
    expect(close({}, { source: { STRIPE_SECRET_KEY: 'a', MAILGUN_KEY: 'b' } }).log[0]).toBe(
      'warn [till] 2 secret values are shorter than 8 characters. The scan does not look for them.',
    )
  })

  it('does nothing for the dev server, with no output, or when it is off', () => {
    const nothing = { log: [], error: undefined }
    const files = { 'a.js': SOURCE.STRIPE_SECRET_KEY }
    expect(close(files, { source: SOURCE }, { command: 'serve' })).toEqual(nothing)
    expect(close(null, { source: SOURCE })).toEqual(nothing)
    expect(close(files, { source: SOURCE, scan: false })).toEqual(nothing)
  })

  it('names each find', () => {
    const value = SOURCE.STRIPE_SECRET_KEY
    const { log, error } = close({ 'a.js': value, 'b.js': btoa(value) }, { source: SOURCE })
    expect(log).toEqual([])
    expect(error).toBe(
      '[till] scan of dist/: 2 secret values found\n' +
        '  STRIPE_SECRET_KEY (secret) in dist/a.js\n' +
        '  STRIPE_SECRET_KEY (secret) in dist/b.js, base64\n' +
        'Remove the value from browser code. If an older build shipped it, rotate the key.',
    )
  })
})

describe('publicFromEnv', () => {
  const key = (name: string, more: object = {}) => ({
    name,
    kind: 'public' as const,
    type: 'int' as const,
    optional: false,
    values_by_env: {},
    ...more,
  })

  it('gives the typed values, the missing keys and the bad keys', () => {
    const keys = [
      key('A'),
      key('B', { default: '2' }),
      key('C'),
      key('D', { optional: true }),
      key('E'),
      key('F', { kind: 'server' }),
      key('G', { type: 'enum', values: ['x'] }),
    ]
    expect(publicFromEnv(keys, { A: '1', E: 'no', F: '3', G: 'x' })).toEqual({
      config: { A: 1, B: 2, G: 'x' },
      missing: ['C'],
      invalid: ['E'],
    })
  })
})

describe('the manifest', () => {
  const resolved = (root: string, options: Parameters<typeof till>[0] = {}) =>
    (till(options).configResolved as (c: ResolvedConfig) => void)({
      root,
    } as unknown as ResolvedConfig)

  it('comes from a parent folder or from the option', () => {
    const root = app('')
    mkdirSync(join(root, 'web', 'src'), { recursive: true })
    expect(() => resolved(join(root, 'web', 'src'))).not.toThrow()
    writeFileSync(join(root, 'bad.yml'), 'version: 2')
    expect(() => resolved(root, { manifest: 'bad.yml' })).toThrow(/bad\.yml is not valid/)
    expect(() => resolved(mkdtempSync(join(tmpdir(), 'till-none-')))).toThrow(/no till\.yml in/)
  })
})
