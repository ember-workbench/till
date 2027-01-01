import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Provider, Reference } from '@till-ts/core'
import { storeError } from '@till-ts/core'
import { parseManifest } from '@till-ts/core/manifest'

import { createAlarm, eventReply } from '../src/commands/watch.js'
import { parseArgs } from '../src/context.js'
import type { Deps } from '../src/index.js'
import { HELP, main, markerName, parseDotenv, planSync, redactor } from '../src/index.js'

// The values in the fake stores. A test checks that no output holds one of them.
const SECRETS = {
  'aws-sm://acme/app#database': 'postgres://app:hunter2-long-password@db.internal:5432/app',
  'aws-sm://acme/app#stripe': 'sk_live_51HxQabcdefghijklmnop',
  'aws-sm://acme/app#web': '4',
  'aws-sm://acme/app#mode': 'hosted',
  'op://Dev/App/stripe': 'sk_test_51HxQdevdevdevdevdev',
} as Record<string, string>

const MANIFEST = `version: 1
environments:
  development:
    local: true
  production:
    aws:
      region: us-east-1
keys:
  DATABASE_URL:
    kind: secret
    type: url
    development: literal:postgres://localhost:5432/app_dev
    production: aws-sm://acme/app#database
  STRIPE_SECRET_KEY:
    kind: secret
    development: op://Dev/App/stripe
    production: aws-sm://acme/app#stripe
  WEB_CONCURRENCY:
    kind: server
    type: int
    default: 2
    production: aws-sm://acme/app#web
  CHECKOUT_MODE:
    kind: public
    type: enum
    values: [hosted, embedded]
    default: embedded
    production: aws-sm://acme/app#mode
targets:
  heroku:
    type: heroku
    token: env:HEROKU_API_KEY
    environments:
      production: acme-prod
  fly:
    type: fly
    token: env:FLY_API_TOKEN
    kinds: [secret]
    environments:
      production: acme-fly
gen:
  ts: src/till.gen.ts
  ruby: lib/till.rb
`

function store(scheme: Provider['scheme'], versions: Record<string, string> = {}) {
  const calls = { resolve: 0, describe: 0 }
  const provider: Provider = {
    scheme,
    name: scheme,
    async resolve(refs: Reference[]) {
      calls.resolve++
      return new Map(
        refs.map(r => [
          r.raw,
          r.raw in SECRETS
            ? { ok: true as const, value: SECRETS[r.raw]!, version: versions[r.raw] ?? 'v1' }
            : {
                ok: false as const,
                error: storeError('not_found', `${r.raw} is not in the store`),
              },
        ]),
      )
    },
    async describe(refs: Reference[]) {
      calls.describe++
      return new Map(
        refs.map(r => [r.raw, { ok: true as const, version: versions[r.raw] ?? 'v1' }]),
      )
    },
  }
  return { provider, calls, versions }
}

function memory(isTTY = false) {
  let text = ''
  return {
    writer: { write: (t: string) => void (text += t), isTTY },
    get text() {
      return text
    },
  }
}

interface Fetched {
  url: string
  method: string
  body?: unknown
}

function world(env: Record<string, string> = {}, routes: Record<string, unknown> = {}) {
  const out = memory()
  const err = memory()
  const aws = store('aws-sm')
  const op = store('op')
  const fetched: Fetched[] = []
  const spawned: { command: string; args: string[]; env: Record<string, string | undefined> }[] = []
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    fetched.push({ url: String(url), method, body })
    const key = Object.keys(routes).find(k => `${method} ${String(url)}`.startsWith(k))
    const reply = key ? routes[key] : {}
    const value = typeof reply === 'function' ? (reply as (b: unknown) => unknown)(body) : reply
    return new Response(JSON.stringify(value ?? {}), { status: 200 })
  }) as typeof fetch
  const deps: Deps = {
    stdout: out.writer,
    stderr: err.writer,
    cwd: dir,
    env,
    providers: { 'aws-sm': aws.provider, op: op.provider },
    spawn: ((
      command: string,
      args: string[],
      options: { env?: Record<string, string | undefined> },
    ) => {
      spawned.push({ command, args, env: options.env ?? {} })
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough
        stderr: PassThrough
        kill: () => void
      }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = () => undefined
      setTimeout(() => {
        child.stdout.end(`connect ${options.env?.DATABASE_URL}\n`)
        child.stderr.end()
        child.emit('exit', 0, null)
      }, 1)
      return child
    }) as unknown as Deps['spawn'],
    fetch: fakeFetch,
    now: () => 0,
    sleep: async () => undefined,
    random: () => 0.5,
  }
  return { deps, out, err, aws, op, fetched, spawned, all: () => out.text + err.text }
}

/** A port that nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return port
}

/** Sends a body to a local port, and gives the status of the answer. */
const post = (port: number, body: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const sent = request({ port, method: 'POST' }, answer => {
      answer.resume()
      resolve(answer.statusCode)
    })
    sent.on('error', reject)
    sent.end(body)
  })

const noValueIn = (text: string) => {
  for (const value of Object.values(SECRETS).filter(v => v.length >= 8))
    expect(text).not.toContain(value)
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'till-cli-'))
  writeFileSync(join(dir, 'till.yml'), MANIFEST)
})
afterEach(() => undefined)

describe('till', () => {
  it('prints help and the version', async () => {
    const w = world()
    expect(await main(['help'], w.deps)).toBe(0)
    expect(w.out.text).toBe(HELP)
    expect(await main(['--version'], w.deps)).toBe(0)
    // The version of package.json, which the release changes, not a copy of it.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string
    }
    expect(w.out.text).toContain(pkg.version)
    expect(await main(['nope'], w.deps)).toBe(2)
    expect(w.err.text).toContain('unknown command')
  })

  it('says when no manifest is found', async () => {
    const w = world()
    w.deps.cwd = mkdtempSync(join(tmpdir(), 'till-empty-'))
    expect(await main(['check'], w.deps)).toBe(2)
    expect(w.err.text).toContain('Run `till init`')
  })
})

describe('till check', () => {
  it('passes for production and prints no value', async () => {
    const w = world()
    expect(await main(['check', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toContain('production')
    noValueIn(w.all())
  })

  it('fails with a list of problems, and no value', async () => {
    const w = world()
    delete SECRETS['aws-sm://acme/app#stripe']
    try {
      expect(await main(['check', '-e', 'production'], w.deps)).toBe(1)
      expect(w.all()).toContain('STRIPE_SECRET_KEY')
      expect(w.all()).toContain('No value was printed')
      noValueIn(w.all())
    } finally {
      SECRETS['aws-sm://acme/app#stripe'] = 'sk_live_51HxQabcdefghijklmnop'
    }
  })

  it('gives JSON with --json', async () => {
    const w = world()
    expect(await main(['check', '-e', 'production', '--json'], w.deps)).toBe(0)
    const report = JSON.parse(w.out.text) as { ok: boolean }
    expect(report.ok).toBe(true)
    noValueIn(w.out.text)
  })

  it('uses only describe with --refs-only', async () => {
    const w = world()
    expect(await main(['check', '-e', 'production', '--refs-only'], w.deps)).toBe(0)
    expect(w.aws.calls.resolve).toBe(0)
    expect(w.aws.calls.describe).toBeGreaterThan(0)
  })
})

describe('till run', () => {
  it('starts the command with the values in its env', async () => {
    const w = world({ PATH: '/bin' })
    expect(await main(['run', '-e', 'production', '--', 'node', 'server.js'], w.deps)).toBe(0)
    expect(w.spawned).toHaveLength(1)
    const child = w.spawned[0]!
    expect(child.command).toBe('node')
    expect(child.args).toEqual(['server.js'])
    expect(child.env.DATABASE_URL).toBe(SECRETS['aws-sm://acme/app#database'])
    expect(child.env.WEB_CONCURRENCY).toBe('4')
    expect(child.env.TILL_ENV).toBe('production')
    expect(child.env.TILL_RUN).toBe('1')
    expect(child.env.PATH).toBe('/bin')
    expect(w.err.text).toContain('No file written')
    noValueIn(w.err.text)
  })

  it('masks secret values in the output with --redact', async () => {
    const w = world()
    expect(await main(['run', '-e', 'production', '--redact', '--', 'node'], w.deps)).toBe(0)
    await new Promise(r => setTimeout(r, 10))
    expect(w.out.text).toContain('connect [till:DATABASE_URL]')
    noValueIn(w.all())
  })

  it('does not start the command when a key fails', async () => {
    const w = world()
    w.deps.providers = { 'aws-sm': store('aws-sm').provider }
    expect(await main(['run', '-e', 'development', '--', 'node'], w.deps)).toBe(1)
    expect(w.spawned).toHaveLength(0)
    expect(w.err.text).toContain('did not start')
  })

  it('needs a command', async () => {
    const w = world()
    expect(await main(['run'], w.deps)).toBe(2)
  })
})

describe('till get and status', () => {
  it('gives the source and version, and not the value', async () => {
    const w = world()
    expect(await main(['get', 'STRIPE_SECRET_KEY', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toContain('aws-sm')
    expect(w.out.text).toContain('hidden')
    noValueIn(w.out.text)
  })

  it('refuses --reveal of a secret in an environment that is not local', async () => {
    const w = world()
    expect(
      await main(['get', 'STRIPE_SECRET_KEY', '-e', 'production', '--reveal'], w.deps),
    ).not.toBe(0)
    noValueIn(w.all())
  })

  it('reveals a secret of a local environment, alone on stdout', async () => {
    const w = world()
    expect(await main(['get', 'STRIPE_SECRET_KEY', '-e', 'development', '--reveal'], w.deps)).toBe(
      0,
    )
    expect(w.out.text).toBe(`${SECRETS['op://Dev/App/stripe']}\n`)
  })

  it('shows the keys, environments and targets', async () => {
    const w = world()
    expect(await main(['status'], w.deps)).toBe(0)
    for (const word of [
      'DATABASE_URL',
      'CHECKOUT_MODE',
      'production',
      'development',
      'heroku',
      'fly',
    ])
      expect(w.out.text).toContain(word)
    noValueIn(w.out.text)
  })
})

describe('till gen', () => {
  it('writes the typed modules, then --check passes', async () => {
    const w = world()
    expect(await main(['gen'], w.deps)).toBe(0)
    expect(existsSync(join(dir, 'src/till.gen.ts'))).toBe(true)
    expect(readFileSync(join(dir, 'lib/till.rb'), 'utf8')).toContain('Till.define')
    const again = world()
    expect(await main(['gen', '--check'], again.deps)).toBe(0)
  })

  it('fails --check when a file is out of date', async () => {
    const w = world()
    expect(await main(['gen', '--check'], w.deps)).toBe(1)
  })
})

describe('till scan', () => {
  it('finds a secret value in a build, and prints the key, not the value', async () => {
    const build = join(dir, 'dist')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(build)
    writeFileSync(join(build, 'app.js'), `const k = "${SECRETS['aws-sm://acme/app#stripe']}"`)
    writeFileSync(join(build, 'ok.js'), 'const mode = "hosted"')
    const w = world()
    expect(await main(['scan', 'dist', '-e', 'production'], w.deps)).toBe(1)
    expect(w.all()).toContain('STRIPE_SECRET_KEY')
    expect(w.all()).toContain('app.js')
    noValueIn(w.all())
  })

  it('passes on a clean build', async () => {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist', 'ok.js'), 'const mode = "hosted"')
    const w = world()
    expect(await main(['scan', 'dist', '-e', 'production'], w.deps)).toBe(0)
  })
})

describe('till init', () => {
  it('writes a manifest from a .env, with references for secrets', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'till-init-'))
    writeFileSync(
      join(fresh, '.env'),
      'DATABASE_URL=postgres://x:y@h/db\nSTRIPE_SECRET_KEY=sk_test_123456789\nPORT=3000\nNEXT_PUBLIC_MODE=hosted\n',
    )
    const w = world()
    w.deps.cwd = fresh
    expect(await main(['init', '--from', '.env', '--vault', 'Dev'], w.deps)).toBe(0)
    const text = readFileSync(join(fresh, 'till.yml'), 'utf8')
    expect(text).toContain('STRIPE_SECRET_KEY')
    expect(text).toContain('op://Dev/')
    expect(text).not.toContain('sk_test_123456789')
    expect(text).toContain('kind: public')
    expect(await main(['init', '--from', '.env'], w.deps)).not.toBe(0)
  })

  it('reads a .env', () => {
    expect(
      Object.fromEntries(parseDotenv('# c\nA=1\nexport B="two words"\nC=\'x#y\'\nD=z # note\n')),
    ).toEqual({ A: '1', B: 'two words', C: 'x#y', D: 'z' })
  })
})

describe('till sync', () => {
  const heroku = 'https://api.heroku.com/apps/acme-prod/config-vars'

  it('plans, then writes, then has nothing to do', async () => {
    let config: Record<string, string> = { OTHER: 'x' }
    const routes = {
      [`GET ${heroku}`]: () => config,
      [`PATCH ${heroku}`]: (body: Record<string, string | null>) => {
        config = { ...config, ...(body as Record<string, string>) }
        return config
      },
    }
    const plan = world({ HEROKU_API_KEY: 'hk' }, routes)
    expect(await main(['sync', 'heroku', '-e', 'production', '--plan'], plan.deps)).toBe(0)
    expect(plan.out.text).toMatch(/\+ {2}DATABASE_URL +secret {2}new/)
    expect(plan.out.text).toContain('nothing was written')
    expect(plan.fetched.some(f => f.method !== 'GET')).toBe(false)
    noValueIn(plan.all())

    const write = world({ HEROKU_API_KEY: 'hk' }, routes)
    expect(await main(['sync', 'heroku', '-e', 'production'], write.deps)).toBe(0)
    expect(config.DATABASE_URL).toBe(SECRETS['aws-sm://acme/app#database'])
    expect(JSON.parse(config.TILL_SYNC!)).toMatchObject({ v: 1, env: 'production' })
    expect(config.OTHER).toBe('x')
    noValueIn(write.all())

    const again = world({ HEROKU_API_KEY: 'hk' }, routes)
    expect(await main(['sync', 'heroku', '-e', 'production'], again.deps)).toBe(0)
    expect(again.out.text).toContain('in sync')
    expect(again.fetched.filter(f => f.method === 'PATCH')).toHaveLength(0)
  })

  it('sends the token of the target', async () => {
    const w = world({ HEROKU_API_KEY: 'hk-token' }, { [`GET ${heroku}`]: {} })
    let auth = ''
    const inner = w.deps.fetch
    w.deps.fetch = (async (url: string, init?: RequestInit) => {
      auth = String((init?.headers as Record<string, string>).Authorization)
      return inner(url, init)
    }) as typeof fetch
    await main(['sync', 'heroku', '-e', 'production', '--plan'], w.deps)
    expect(auth).toBe('Bearer hk-token')
  })

  it('needs the token env var', async () => {
    const w = world()
    expect(await main(['sync', 'heroku', '-e', 'production'], w.deps)).toBe(1)
    expect(w.err.text).toContain('HEROKU_API_KEY')
  })

  it('uses a marker on Fly, and only the kinds of the target', async () => {
    let names: string[] = []
    const routes = {
      'POST https://api.fly.io/graphql': (body: {
        query: string
        variables: { input?: { secrets?: { key: string }[]; keys?: string[] } }
      }) => {
        if (body.query.startsWith('query'))
          return { data: { app: { secrets: names.map(name => ({ name })) } } }
        if (body.query.includes('setSecrets'))
          names = [...new Set([...names, ...body.variables.input!.secrets!.map(s => s.key)])]
        if (body.query.includes('unsetSecrets'))
          names = names.filter(n => !body.variables.input!.keys!.includes(n))
        return { data: {} }
      },
    }
    const w = world({ FLY_API_TOKEN: 'fly' }, routes)
    expect(await main(['sync', 'fly', '-e', 'production'], w.deps)).toBe(0)
    expect(names).toContain('DATABASE_URL')
    expect(names).not.toContain('WEB_CONCURRENCY')
    expect(names.filter(n => n.startsWith('TILL_SYNC_'))).toHaveLength(1)
    noValueIn(w.all())

    const again = world({ FLY_API_TOKEN: 'fly' }, routes)
    expect(await main(['sync', 'fly', '-e', 'production'], again.deps)).toBe(0)
    expect(again.out.text).toContain('in sync')
  })

  it('does not write when a key fails', async () => {
    const w = world({ HEROKU_API_KEY: 'hk' }, { [`GET ${heroku}`]: {} })
    w.deps.providers = { 'aws-sm': store('aws-sm').provider, op: store('op').provider }
    delete SECRETS['aws-sm://acme/app#web']
    try {
      expect(await main(['sync', 'heroku', '-e', 'production'], w.deps)).toBe(1)
      expect(w.out.text).toContain('Nothing was written')
      expect(w.fetched).toHaveLength(0)
    } finally {
      SECRETS['aws-sm://acme/app#web'] = '4'
    }
  })
})

describe('the sync plan', () => {
  const desired = [
    { key: 'A', kind: 'secret' as const, value: 'a', version: 'v2' },
    { key: 'B', kind: 'server' as const, value: 'b', version: 'v1' },
  ]

  it('adds, changes, keeps and prunes from the record', async () => {
    const state = {
      names: new Set(['A', 'B', 'OLD', 'MINE', 'TILL_SYNC']),
      record: { v: 1 as const, env: 'p', keys: { A: 'v1', B: 'v1', OLD: 'v1' } },
    }
    const plan = await planSync('p', desired, state, { readsRecord: true, prune: true })
    expect(plan.change.map(d => d.key)).toEqual(['A'])
    expect(plan.same.map(d => d.key)).toEqual(['B'])
    expect(plan.remove).toEqual(['OLD'])
  })

  it('keeps a key that sync wrote in the record, until --prune removes it', async () => {
    const state = {
      names: new Set(['A', 'B', 'OLD']),
      record: { v: 1 as const, env: 'p', keys: { A: 'v1', OLD: 'v1', GONE: 'v1' } },
    }
    const keep = await planSync('p', desired, state, { readsRecord: true, prune: false })
    expect(keep.record.keys).toEqual({ A: 'v2', B: 'v1', OLD: 'v1' })
    expect(keep.remove).toEqual([])
    const prune = await planSync('p', desired, state, { readsRecord: true, prune: true })
    expect(prune.record.keys).toEqual({ A: 'v2', B: 'v1' })
    expect(prune.remove).toEqual(['OLD'])
  })

  it('never removes a variable that sync did not write', async () => {
    const state = { names: new Set(['A', 'MINE']), record: null }
    const plan = await planSync('p', desired, state, { readsRecord: true, prune: true })
    expect(plan.remove).toEqual([])
    expect(plan.add.map(d => d.key)).toEqual(['A', 'B'])
  })

  it('makes a marker of 16 hex digits from the record', async () => {
    const name = await markerName({ v: 1, env: 'p', keys: { A: 'v2' } })
    expect(name).toMatch(/^TILL_SYNC_[0-9A-F]{16}$/)
  })
})

describe('the redactor', () => {
  it('masks values across chunks', () => {
    const mask = redactor([{ key: 'K', value: 'abcdefgh' }])
    expect(mask.push('one abcd')).toBe('')
    expect(mask.push('efgh two\nthree ')).toBe('one [till:K] two\n')
    expect(mask.end()).toBe('three ')
  })

  it('leaves short values alone', () => {
    const mask = redactor([{ key: 'K', value: 'abc' }])
    expect(mask.push('abc\n')).toBe('abc\n')
  })
})

const writeManifest = (text: string) => writeFileSync(join(dir, 'till.yml'), text)

describe('till status, in more detail', () => {
  it('marks a generated file that is not current, then a current one', async () => {
    const before = world()
    expect(await main(['status'], before.deps)).toBe(0)
    expect(before.out.text).toContain('not current: run `till gen`')
    expect(await main(['gen'], world().deps)).toBe(0)
    const after = world()
    expect(await main(['status'], after.deps)).toBe(0)
    expect(after.out.text).not.toContain('not current')
    expect(after.out.text).toContain('Generated code')
  })

  it('shows the live settings', async () => {
    writeManifest(
      `${MANIFEST}live:\n  publish: dovetail-server\n  url: wss://live.example/dovetail\n  interval: 30s\n  events: aws-eventbridge\n`,
    )
    const w = world()
    expect(await main(['status'], w.deps)).toBe(0)
    expect(w.out.text).toContain(
      'Live: dovetail-server · wss://live.example/dovetail · every 30 s · events: aws-eventbridge',
    )
  })

  it('shows the versions of an environment with --versions, and no value', async () => {
    const w = world()
    expect(await main(['status', '--versions', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toContain('Versions in production (no value is read)')
    expect(w.out.text).toMatch(/DATABASE_URL +v1/)
    expect(w.aws.calls.resolve).toBe(0)
    noValueIn(w.all())
  })
})

describe('till get, in more detail', () => {
  it('needs a key', async () => {
    const w = world()
    expect(await main(['get'], w.deps)).toBe(2)
    expect(w.err.text).toContain('till get needs a key')
  })

  it('fails for a key that the manifest does not have', async () => {
    const w = world()
    expect(await main(['get', 'NOPE'], w.deps)).toBe(1)
    expect(w.err.text).toContain('NOPE is not a key of the manifest')
  })

  it('shows the default of a key that is not secret', async () => {
    const w = world()
    expect(await main(['get', 'CHECKOUT_MODE', '-e', 'development'], w.deps)).toBe(0)
    expect(w.out.text).toContain('CHECKOUT_MODE · public · enum · development')
    expect(w.out.text).toMatch(/source +default {2}embedded/)
    expect(w.out.text).toContain('hidden: use --reveal to print it')
  })

  it('shows the key of a secret as hidden in a production environment', async () => {
    const w = world()
    expect(await main(['get', 'DATABASE_URL', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toMatch(/value +hidden\n/)
    expect(w.out.text).toMatch(/source +aws-sm {2}/)
  })

  it('prints a value that is not secret with --reveal, in production', async () => {
    const w = world()
    expect(await main(['get', 'CHECKOUT_MODE', '-e', 'production', '--reveal'], w.deps)).toBe(0)
    expect(w.out.text).toBe('hosted\n')
  })

  it('fails with --reveal when the store has no value', async () => {
    const w = world()
    delete SECRETS['aws-sm://acme/app#mode']
    try {
      expect(await main(['get', 'CHECKOUT_MODE', '-e', 'production', '--reveal'], w.deps)).toBe(1)
      expect(w.out.text).toBe('')
      expect(w.err.text).toContain('CHECKOUT_MODE: ')
    } finally {
      SECRETS['aws-sm://acme/app#mode'] = 'hosted'
    }
  })

  it('fails when the store gives an error, and shows the message as the version', async () => {
    const w = world()
    w.aws.provider.describe = async (refs: Reference[]) =>
      new Map(
        refs.map(r => [
          r.raw,
          { ok: false as const, error: storeError('access_denied', 'no access') },
        ]),
      )
    expect(await main(['get', 'DATABASE_URL', '-e', 'production'], w.deps)).toBe(1)
    expect(w.out.text).toMatch(/version +no access/)
  })
})

describe('till doctor', () => {
  const generated = async () => {
    expect(await main(['gen'], world().deps)).toBe(0)
  }

  it('passes when the manifest is valid and each file is current', async () => {
    await generated()
    const w = world()
    expect(await main(['doctor', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toContain('· doctor')
    expect(w.out.text).toContain('Node ')
    expect(w.out.text).toContain('till.yml: valid, 4 keys')
    expect(w.out.text).toContain('environment production')
    expect(w.out.text).toContain('src/till.gen.ts is current')
  })

  it('fails when a generated file is not current', async () => {
    const w = world()
    expect(await main(['doctor', '-e', 'production'], w.deps)).toBe(1)
    expect(w.out.text).toContain('src/till.gen.ts is not current')
    expect(w.out.text).toContain('Run `till gen`')
  })

  it('stops when there is no manifest', async () => {
    const w = world()
    w.deps.cwd = mkdtempSync(join(tmpdir(), 'till-empty-'))
    expect(await main(['doctor'], w.deps)).toBe(1)
    expect(w.out.text).toContain('till.yml')
    expect(w.out.text).toContain('Run `till init`')
  })

  it('stops when the manifest is not valid', async () => {
    writeManifest('version: 2\n')
    const w = world()
    expect(await main(['doctor'], w.deps)).toBe(1)
    expect(w.out.text).toContain(': not valid')
  })

  it('stops when the environment is not known', async () => {
    const w = world()
    expect(await main(['doctor', '-e', 'nowhere'], w.deps)).toBe(1)
    expect(w.out.text).toMatch(/✗ environment/)
  })

  it('fails when a store has no provider', async () => {
    await generated()
    const w = world()
    w.deps.providers = {}
    expect(await main(['doctor', '-e', 'production'], w.deps)).toBe(1)
    expect(w.out.text).toContain('no provider for aws-sm://')
  })

  it('prints the checks of a provider, and the hint of a check that fails', async () => {
    await generated()
    const w = world()
    w.aws.provider.doctor = async () => [
      { ok: true, label: 'aws cli is there' },
      { ok: false, label: 'aws credentials', hint: 'Run aws sso login' },
    ]
    expect(await main(['doctor', '-e', 'production'], w.deps)).toBe(1)
    expect(w.out.text).toContain('aws cli is there')
    expect(w.out.text).toContain('aws credentials')
    expect(w.out.text).toContain('Run aws sso login')
  })

  it('runs the check of the AWS stores one time', async () => {
    await generated()
    writeManifest(
      MANIFEST.replace(
        'production: aws-sm://acme/app#stripe',
        'production: aws-ssm:///acme/stripe',
      ),
    )
    await generated()
    const w = world()
    let calls = 0
    const doctor = async () => {
      calls++
      return [{ ok: true, label: 'aws credentials' }]
    }
    w.aws.provider.doctor = doctor
    const ssm = store('aws-ssm').provider
    ssm.doctor = doctor
    w.deps.providers = { ...w.deps.providers, 'aws-ssm': ssm }
    expect(await main(['doctor', '-e', 'production'], w.deps)).toBe(0)
    expect(calls).toBe(1)
  })
})

describe('till init, in more detail', () => {
  const fresh = () => {
    const folder = mkdtempSync(join(tmpdir(), 'till-init-'))
    const w = world()
    w.deps.cwd = folder
    return { folder, w }
  }

  it('writes an example manifest with no .env', async () => {
    const { folder, w } = fresh()
    expect(await main(['init'], w.deps)).toBe(0)
    const text = readFileSync(join(folder, 'till.yml'), 'utf8')
    expect(text).toContain('  DATABASE_URL:\n    kind: secret\n    type: url\n')
    expect(text).toContain('    development: postgres://localhost/')
    expect(text).toContain('  WEB_CONCURRENCY:\n    kind: server\n    type: int\n    default: 2\n')
    expect(text).toContain('gen:\n  ts: till.gen.ts\n')
    expect(w.out.text).toBe(
      'Wrote till.yml.\nNext: change the references to your stores, then run `till check`.\n',
    )
  })

  it('does not write over a manifest without --force', async () => {
    const { folder, w } = fresh()
    writeFileSync(join(folder, 'till.yml'), 'old')
    expect(await main(['init'], w.deps)).toBe(1)
    expect(w.err.text).toContain('till.yml is there already. Use --force to write over it.')
    expect(readFileSync(join(folder, 'till.yml'), 'utf8')).toBe('old')
    expect(await main(['init', '--force'], w.deps)).toBe(0)
    expect(readFileSync(join(folder, 'till.yml'), 'utf8')).toContain('version: 1')
  })

  it('fails when the --from file is not there', async () => {
    const { w } = fresh()
    expect(await main(['init', '--from', 'missing.env'], w.deps)).toBe(1)
    expect(w.err.text).toContain('missing.env is not found')
  })

  it('writes an empty key list for an empty .env, and says how many keys', async () => {
    const { folder, w } = fresh()
    writeFileSync(join(folder, '.env'), '# nothing\n')
    expect(await main(['init', '--from', '.env'], w.deps)).toBe(0)
    expect(readFileSync(join(folder, 'till.yml'), 'utf8')).toContain('keys:\n  {}\ngen:')
    expect(w.out.text).toBe(
      'Wrote till.yml from .env: 0 keys.\nNext: change the references to your stores, then run `till check`.\n',
    )
  })

  it('gives a default to a key that is not secret, and counts the secrets', async () => {
    const { folder, w } = fresh()
    writeFileSync(join(folder, '.env'), 'PORT=3000\nMODE=on\nSTRIPE_SECRET=abc\n')
    expect(await main(['init', '--from', '.env', '--vault', 'Dev'], w.deps)).toBe(0)
    const text = readFileSync(join(folder, 'till.yml'), 'utf8')
    expect(text).toContain('  PORT:\n    kind: server\n    type: int\n    default: 3000\n')
    expect(text).toContain('    default: "on"\n')
    expect(text).toContain('    development: op://Dev/')
    expect(text).toContain('/stripe_secret\n')
    expect(text).toContain('    production: aws-sm://')
    expect(w.out.text).toContain('Wrote till.yml from .env: 3 keys.')
    expect(w.out.text).toContain(
      '1 secret now has a reference, not the value from .env. Put each value in the store, then run `till check`.\nThen delete .env: till.yml replaces it.\n',
    )
    expect(w.out.text).not.toContain('abc')
  })
})

describe('till check, in more detail', () => {
  it('checks each environment with --all, and prints one JSON list', async () => {
    const w = world()
    expect(await main(['check', '--all', '--json'], w.deps)).toBe(0)
    const reports = JSON.parse(w.out.text) as { environment: string; ok: boolean }[]
    expect(reports.map(r => r.environment)).toEqual(['development', 'production'])
    noValueIn(w.out.text)
  })

  it('gives the problem and the version of each key in the JSON', async () => {
    const w = world()
    delete SECRETS['aws-sm://acme/app#stripe']
    try {
      expect(await main(['check', '-e', 'production', '--json'], w.deps)).toBe(1)
      const report = JSON.parse(w.out.text) as {
        ok: boolean
        keys: { key: string; status: string; version?: string; problem?: string; source: string }[]
      }
      expect(report.ok).toBe(false)
      const stripe = report.keys.find(k => k.key === 'STRIPE_SECRET_KEY')!
      expect(stripe.status).toBe('error')
      expect(stripe.problem).toContain('is not in the store')
      expect(stripe.version).toBeUndefined()
      const database = report.keys.find(k => k.key === 'DATABASE_URL')!
      expect(database).toMatchObject({ source: 'aws-sm', status: 'ok', version: 'v1' })
      expect(database.problem).toBeUndefined()
    } finally {
      SECRETS['aws-sm://acme/app#stripe'] = 'sk_live_51HxQabcdefghijklmnop'
    }
  })

  it('prints one line for each key with --verbose', async () => {
    const w = world()
    expect(await main(['check', '-e', 'production', '-v'], w.deps)).toBe(0)
    expect(w.out.text).toMatch(/✓ +DATABASE_URL +secret +aws-sm/)
    expect(w.out.text).toContain('4 of 4 keys pass. 0 problems. No value was printed.')
    noValueIn(w.out.text)
  })

  it('prints the short line, and the mode of --refs-only', async () => {
    const w = world()
    expect(await main(['check', '-e', 'production', '--refs-only'], w.deps)).toBe(0)
    expect(w.out.text).toContain(' · references only\n')
    expect(w.out.text).toMatch(/✓ 4 of 4 keys pass · 1 store · 0\.0 s\n/)
  })

  it('fails with --all when only one of the environments passes', async () => {
    const w = world()
    // The development environment reads a key from 1Password, and there is no provider for it.
    w.deps.providers = { 'aws-sm': w.aws.provider }
    expect(await main(['check', '--all', '--json'], w.deps)).toBe(1)
    const reports = JSON.parse(w.out.text) as { environment: string; ok: boolean }[]
    expect(reports.map(r => [r.environment, r.ok])).toEqual([
      ['development', false],
      ['production', true],
    ])
    noValueIn(w.all())
  })

  it('prints only the header and the short line with no --json', async () => {
    const w = world()
    const times = [1000, 3500]
    w.deps.now = () => times.shift()!
    expect(await main(['check', '-e', 'production'], w.deps)).toBe(0)
    const lines = w.out.text.split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^till \S+ · environment production$/)
    expect(lines[1]).toBe('  ✓ 4 of 4 keys pass · 1 store · 2.5 s')
    expect(lines[2]).toBe('')
  })

  it.each(['--manifest', '-f'])('reads the manifest that %s names', async flag => {
    writeFileSync(
      join(dir, 'other.yml'),
      'version: 1\nenvironments:\n  staging: {}\nkeys:\n  PORT:\n    kind: server\n    default: 3000\n',
    )
    const w = world()
    expect(await main(['check', flag, 'other.yml', '-e', 'staging'], w.deps)).toBe(0)
    expect(w.out.text).toContain('environment staging')
    expect(w.out.text).toContain('1 of 1 key pass')
  })
})

describe('till sync, in more detail', () => {
  const heroku = 'https://api.heroku.com/apps/acme-prod/config-vars'
  const record = (keys: Record<string, string>) => JSON.stringify({ v: 1, env: 'production', keys })
  const current = {
    DATABASE_URL: 'v1',
    STRIPE_SECRET_KEY: 'v1',
    WEB_CONCURRENCY: 'v1',
    CHECKOUT_MODE: 'v1',
  }

  it('needs a target, and names the targets of the manifest', async () => {
    const w = world()
    expect(await main(['sync'], w.deps)).toBe(2)
    expect(w.err.text).toContain('till sync needs a target: heroku, fly')
  })

  it('fails for a target that the manifest does not have', async () => {
    const w = world()
    expect(await main(['sync', 'nope'], w.deps)).toBe(1)
    expect(w.err.text).toContain('nope is not a target of the manifest')
  })

  it('fails for an environment that the target does not map', async () => {
    const w = world({ HEROKU_API_KEY: 'hk' })
    expect(await main(['sync', 'heroku', '-e', 'development'], w.deps)).toBe(1)
    expect(w.err.text).toContain('heroku has no mapping for development')
  })

  it('syncs each mapped environment when there is no --env', async () => {
    const w = world({ HEROKU_API_KEY: 'hk' }, { [`GET ${heroku}`]: {} })
    expect(await main(['sync', 'heroku', '--plan'], w.deps)).toBe(0)
    expect(w.out.text).toContain('till sync heroku · production → acme-prod · plan only')
  })

  it('shows a key whose version changed, and counts the keys', async () => {
    const vars = { ...current, TILL_SYNC: record({ ...current, DATABASE_URL: 'v0' }) }
    const w = world({ HEROKU_API_KEY: 'hk' }, { [`GET ${heroku}`]: vars })
    expect(await main(['sync', 'heroku', '-e', 'production', '--plan'], w.deps)).toBe(0)
    expect(w.out.text).toMatch(/~ {2}DATABASE_URL +secret {2}version changed/)
    expect(w.out.text).toMatch(/= {2}STRIPE_SECRET_KEY +secret\n/)
    expect(w.out.text).toContain('1 to write, 3 the same. Plan only: nothing was written.')
  })

  it('removes a key that sync wrote and the manifest dropped, with --prune', async () => {
    const vars = { ...current, OLD: 'x', TILL_SYNC: record({ ...current, OLD: 'v1' }) }
    let patched: Record<string, string | null> = {}
    const routes = {
      [`GET ${heroku}`]: vars,
      [`PATCH ${heroku}`]: (body: Record<string, string | null>) => {
        patched = body
        return {}
      },
    }
    const w = world({ HEROKU_API_KEY: 'hk' }, routes)
    expect(await main(['sync', 'heroku', '-e', 'production', '--prune'], w.deps)).toBe(0)
    expect(w.out.text).toMatch(/- {2}OLD +not in the manifest/)
    expect(patched.OLD).toBeNull()
    expect(w.out.text).toContain(
      'wrote 0 keys and the TILL_SYNC record, removed 1. No value was printed.',
    )
    expect(w.out.text).toContain('Heroku restarts the dynos of the app with the new values.')
  })

  it('removes nothing with no --prune, and keeps the key in the record', async () => {
    const vars = {
      ...current,
      OLD: 'x',
      TILL_SYNC: record({ ...current, OLD: 'v1', WEB_CONCURRENCY: 'v0' }),
    }
    let patched: Record<string, string | null> = {}
    const routes = {
      [`GET ${heroku}`]: vars,
      [`PATCH ${heroku}`]: (body: Record<string, string | null>) => (patched = body),
    }
    const w = world({ HEROKU_API_KEY: 'hk' }, routes)
    expect(await main(['sync', 'heroku', '-e', 'production'], w.deps)).toBe(0)
    expect(Object.keys(patched).sort()).toEqual(['TILL_SYNC', 'WEB_CONCURRENCY'])
    expect(JSON.parse(patched.TILL_SYNC!)).toMatchObject({ keys: { ...current, OLD: 'v1' } })
  })

  it('fails when the first of two environments fails, and syncs the second', async () => {
    writeManifest(
      MANIFEST.replace(
        '      production: acme-prod\n',
        '      development: dev\n      production: acme-prod\n',
      ),
    )
    const w = world({ HEROKU_API_KEY: 'hk' })
    w.deps.providers = { 'aws-sm': w.aws.provider }
    expect(await main(['sync', 'heroku'], w.deps)).toBe(1)
    expect(w.fetched.map(f => f.method)).toEqual(['GET', 'PATCH'])
  })

  it('warns that --prune removes nothing on a target with no record', async () => {
    const routes = {
      'POST https://api.fly.io/graphql': () => ({ data: { app: { secrets: [] } } }),
    }
    const w = world({ FLY_API_TOKEN: 'fly' }, routes)
    expect(await main(['sync', 'fly', '-e', 'production', '--plan', '--prune'], w.deps)).toBe(0)
    expect(w.out.text).toContain(
      '! this target cannot give back the record of the last sync, so --prune removes nothing',
    )
  })
})

describe('till watch', () => {
  const live = (extra = '') =>
    `${MANIFEST}live:\n  publish: dovetail-server\n  url: https://live.example/dovetail\n  token: env:LIVE_TOKEN\n${extra}`
  const HEADER = 'versions only, no secret value is read\n'

  it('needs a live section, or --dry-run', async () => {
    const w = world()
    expect(await main(['watch', '-e', 'production', '--once'], w.deps)).toBe(1)
    expect(w.err.text).toContain('till.yml has no live section')
  })

  it('reads the versions once with --dry-run, and sends nothing', async () => {
    const w = world()
    expect(await main(['watch', '-e', 'production', '--once', '--dry-run'], w.deps)).toBe(0)
    expect(w.out.text).toBe(
      `till watch · production · dry run · ${HEADER}  ✓ 4 versions read. Dry run: nothing sent.\n`,
    )
    expect(w.fetched).toHaveLength(0)
  })

  it('reads the versions once and sends the public config', async () => {
    writeManifest(live())
    const w = world({ LIVE_TOKEN: 'tok' })
    expect(await main(['watch', '-e', 'production', '--once'], w.deps)).toBe(0)
    expect(w.out.text).toContain(
      `till watch · production · dovetail-server https://live.example/dovetail · ${HEADER}`,
    )
    expect(w.fetched.map(f => `${f.method} ${f.url}`)).toEqual([
      'POST https://live.example/dovetail/till/publish',
    ])
    noValueIn(JSON.stringify(w.fetched))
  })

  it('takes the interval of the option, then of the live section, then one minute', async () => {
    const first = async (argv: string[]) => {
      const w = world({ LIVE_TOKEN: 'tok' })
      let time = 0
      w.deps.sleep = async ms => {
        time = ms
        throw new Error('stop')
      }
      expect(await main(['watch', '-e', 'production', ...argv], w.deps)).toBe(1)
      return time
    }
    expect(await first(['--dry-run'])).toBe(60_000)
    writeManifest(live('  interval: 30s\n'))
    expect(await first([])).toBe(30_000)
    expect(await first(['--interval', '5s'])).toBe(5000)
  })

  it('sends nothing with --dry-run, also with a live section', async () => {
    writeManifest(live())
    const w = world({ LIVE_TOKEN: 'tok' })
    expect(await main(['watch', '-e', 'production', '--once', '--dry-run'], w.deps)).toBe(0)
    expect(w.fetched).toEqual([])
  })

  it('needs the token env var of the live section', async () => {
    writeManifest(live())
    const w = world()
    expect(await main(['watch', '-e', 'production', '--once'], w.deps)).toBe(1)
    expect(w.err.text).toContain('live.token: the env var LIVE_TOKEN is not set')
  })

  it('prints a change, and syncs the targets of sync_on_change, at each interval', async () => {
    writeManifest(live('  sync_on_change: [heroku]\n'))
    const heroku = 'https://api.heroku.com/apps/acme-prod/config-vars'
    const w = world(
      { LIVE_TOKEN: 'tok', HEROKU_API_KEY: 'hk' },
      { [`GET ${heroku}`]: {}, [`PATCH ${heroku}`]: {} },
    )
    let sleeps = 0
    w.deps.sleep = async () => {
      sleeps++
      if (sleeps === 1) w.aws.versions['aws-sm://acme/app#database'] = 'v2'
      else throw new Error('stop')
    }
    expect(await main(['watch', '-e', 'production'], w.deps)).toBe(1)
    expect(w.err.text).toContain('till watch: Error: stop')
    expect(w.out.text).toContain('✓ DATABASE_URL (secret) v1 → v2')
    expect(w.out.text).toContain('till sync heroku · production → acme-prod')
    expect(w.fetched.some(f => f.method === 'PATCH')).toBe(true)
    noValueIn(w.all())
  })

  it('prints the error of a poll, and goes on', async () => {
    writeManifest(live())
    const w = world({ LIVE_TOKEN: 'tok' })
    let sleeps = 0
    w.deps.sleep = async () => {
      if (++sleeps === 3) throw new Error('stop')
    }
    w.deps.fetch = (async () => new Response('', { status: 500 })) as typeof fetch
    expect(await main(['watch', '-e', 'production'], w.deps)).toBe(1)
    expect(sleeps).toBe(3)
    expect(w.err.text).toMatch(/✗ \w+Error: .*500/)
  })

  it('fails with --once when the poll fails, and does not say that it sent', async () => {
    writeManifest(live())
    const w = world({ LIVE_TOKEN: 'tok' })
    w.deps.fetch = (async () => new Response('', { status: 500 })) as typeof fetch
    expect(await main(['watch', '-e', 'production', '--once'], w.deps)).toBe(1)
    expect(w.err.text).toMatch(/✗ \w+Error: .*500/)
    expect(w.out.text).not.toContain('sent')
  })
})

describe('the store events of till watch', () => {
  it('keeps an event that comes when nothing waits', async () => {
    const alarm = createAlarm()
    let sleeps = 0
    const sleep = async () => void sleeps++
    const never = () => new Promise<void>(() => undefined)
    alarm.ring()
    alarm.ring()
    await alarm.wait(never)
    await alarm.wait(sleep)
    expect(sleeps).toBe(1)
    const waits = alarm.wait(never)
    alarm.ring()
    await waits
    await alarm.wait(sleep)
    expect(sleeps).toBe(2)
  })

  it('polls again at once for an event that comes during a poll', async () => {
    writeManifest(`${MANIFEST}live:\n  publish: neon\n  url: http://x\n  token: env:T\n`)
    const w = world({ T: 't' })
    const port = await freePort()
    const describe = w.aws.provider.describe
    let polls = 0
    w.aws.provider.describe = async (references, context) => {
      if (++polls === 2) await post(port, '[]')
      return describe(references, context)
    }
    let sleeps = 0
    w.deps.sleep = () => {
      sleeps++
      if (sleeps === 1) return Promise.resolve()
      // Only an event can end this wait, and the third poll ends the test.
      return new Promise((_, reject) => setTimeout(() => reject(new Error(`polls ${polls}`)), 200))
    }
    expect(await main(['watch', '-e', 'production', '--listen', String(port)], w.deps)).toBe(1)
    expect(w.err.text).toContain('Error: polls 3')
  })

  it('refuses an event with a large body', async () => {
    const w = world()
    const port = await freePort()
    w.deps.sleep = () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error('stop')), 200))
    const running = main(
      ['watch', '-e', 'production', '--dry-run', '--listen', String(port)],
      w.deps,
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await post(port, 'x'.repeat(2 * 1024 * 1024))).toBe(413)
    expect(await post(port, '[]')).toBe(204)
    expect(await running).toBe(1)
    expect(w.out.text).toContain(`  listen on :${port} for store events\n`)
  })
})

describe('the answer to a store event', () => {
  it('answers a validation event of Event Grid with its code', () => {
    const body = JSON.stringify([
      {
        eventType: 'Microsoft.EventGrid.SubscriptionValidationEvent',
        data: { validationCode: 'abc123' },
      },
    ])
    expect(eventReply(body)).toEqual({
      status: 200,
      json: JSON.stringify({ validationResponse: 'abc123' }),
    })
  })

  it('answers 204 for another event, for an empty body and for text that is not JSON', () => {
    expect(eventReply(JSON.stringify([{ eventType: 'Other' }]))).toEqual({ status: 204 })
    expect(eventReply('')).toEqual({ status: 204 })
    expect(eventReply('not json')).toEqual({ status: 204 })
    expect(eventReply('{}')).toEqual({ status: 204 })
  })
})

describe('till, the exit and the errors', () => {
  it('prints the version with -V and with version', async () => {
    for (const flag of ['-V', 'version']) {
      const w = world()
      expect(await main([flag], w.deps)).toBe(0)
      expect(w.out.text).toMatch(/^\d+\.\d+\.\d+\S*\n$/)
    }
  })

  it('prints the help and exits with 2 when there is no command', async () => {
    const w = world()
    expect(await main([], w.deps)).toBe(2)
    expect(w.out.text).toBe(HELP)
  })

  it('prints the help with --help and -h', async () => {
    for (const flag of ['--help', '-h']) {
      const w = world()
      expect(await main([flag], w.deps)).toBe(0)
      expect(w.out.text).toBe(HELP)
    }
  })

  it('prints the name and the message of an error that is not a usage error', async () => {
    const w = world({ HEROKU_API_KEY: 'hk' })
    w.deps.fetch = (async () => new Response('', { status: 500 })) as typeof fetch
    expect(await main(['sync', 'heroku', '-e', 'production'], w.deps)).toBe(1)
    expect(w.err.text).toBe(
      'till sync: TargetError: Heroku: read config vars: the API answered 500\n',
    )
  })
})

describe('till run, in more detail', () => {
  it('prints nothing of its own with --quiet', async () => {
    const w = world()
    expect(await main(['run', '-e', 'production', '--quiet', '--', 'node'], w.deps)).toBe(0)
    expect(w.err.text).toBe('')
    expect(w.spawned).toHaveLength(1)
  })

  it('masks the secrets when CI is true, unless --no-redact', async () => {
    const ci = world({ CI: 'true' })
    expect(await main(['run', '-e', 'production', '--', 'node'], ci.deps)).toBe(0)
    await new Promise(r => setTimeout(r, 10))
    expect(ci.out.text).toContain('[till:DATABASE_URL]')
    const open = world({ CI: 'true' })
    expect(await main(['run', '-e', 'production', '--no-redact', '--', 'node'], open.deps)).toBe(0)
    await new Promise(r => setTimeout(r, 10))
    expect(open.out.text).toBe('')
    expect(open.err.text).not.toContain('postgres://')
  })

  it('names each source with its count, literal and default first', async () => {
    writeManifest(`version: 1
environments:
  development:
    local: true
keys:
  A_LITERAL:
    kind: server
    development: literal:one
  A_DEFAULT:
    kind: server
    default: two
  OP_KEY:
    kind: secret
    development: op://Dev/App/key
  VAULT_KEY:
    kind: secret
    development: vault://secret/app#key
  GCP_KEY:
    kind: secret
    development: gcp-sm://proj/key
  AZURE_KEY:
    kind: secret
    development: azure-kv://myvault/key
  AWS_KEY:
    kind: secret
    development: aws-sm://acme/app#web
`)
    const w = world()
    const any = (scheme: Provider['scheme']): Provider => ({
      scheme,
      name: scheme,
      async resolve(refs: Reference[]) {
        return new Map(
          refs.map(r => [r.raw, { ok: true as const, value: 'a-value', version: 'v1' }]),
        )
      },
      async describe(refs: Reference[]) {
        return new Map(refs.map(r => [r.raw, { ok: true as const, version: 'v1' }]))
      },
    })
    w.deps.providers = {
      ...w.deps.providers,
      op: any('op'),
      'aws-sm': any('aws-sm'),
      vault: any('vault'),
      'gcp-sm': any('gcp-sm'),
      'azure-kv': any('azure-kv'),
    }
    expect(await main(['run', '-e', 'development', '--', 'node'], w.deps)).toBe(0)
    const lines = w.err.text.split('\n')
    const start = lines.findIndex(l => l.includes('literal'))
    expect(lines.slice(start, start + 7).map(l => l.replace(/^ +✓ +/, ''))).toEqual([
      'literal                    1 key',
      'default                    1 key',
      '1Password · Dev            1 key',
      'Vault · secret             1 key',
      'GCP Secret Manager · proj  1 key',
      'Azure Key Vault · myvault  1 key',
      'AWS Secrets Manager        1 key',
    ])
  })
})

describe('till run --watch', () => {
  type Child = EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    kill: (signal?: string) => void
  }

  /** Children that stay alive until they are killed. A hook (shell: true) ends at once. */
  function livingChildren(w: ReturnType<typeof world>) {
    const children: Child[] = []
    w.deps.spawn = ((_command: string, _args: string[], options: { shell?: boolean | string }) => {
      const child = new EventEmitter() as Child
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = signal => void queueMicrotask(() => child.emit('exit', null, signal ?? null))
      children.push(child)
      w.spawned.push({ command: _command, args: _args, env: {} })
      if (options.shell === true) setTimeout(() => child.emit('exit', 0, null), 1)
      return child
    }) as unknown as Deps['spawn']
    return children
  }

  /** A sleep that does `step` for the nth call, and gives a macrotask to the children. */
  function sleeps(w: ReturnType<typeof world>, step: (n: number, ms: number) => void) {
    const times: number[] = []
    w.deps.sleep = async ms => {
      times.push(ms)
      await new Promise(resolve => setTimeout(resolve, 1))
      step(times.length, ms)
    }
    return times
  }

  const changeDatabase = (w: ReturnType<typeof world>) => {
    w.aws.versions['aws-sm://acme/app#database'] = 'v2'
  }

  it('restarts the command after a random delay when a version changes', async () => {
    const w = world()
    const children = livingChildren(w)
    const times = sleeps(w, n => {
      if (n === 1) changeDatabase(w)
      if (n === 3) children[1]!.emit('exit', 0, null)
    })
    expect(await main(['run', '-e', 'production', '--watch', '--', 'node', 'app.js'], w.deps)).toBe(
      0,
    )
    expect(times).toEqual([60_000, 15_000, 60_000])
    expect(w.spawned.map(s => s.command)).toEqual(['node', 'node'])
    expect(w.err.text).toContain('Till: DATABASE_URL changed. Restart node in 15.0 s.')
  })

  it('uses --interval and --restart-delay', async () => {
    const w = world()
    const children = livingChildren(w)
    const times = sleeps(w, n => {
      if (n === 1) changeDatabase(w)
      if (n === 3) children[1]!.emit('exit', 0, null)
    })
    const argv = ['run', '-e', 'production', '--watch', '--interval', '5s', '--restart-delay', '2s']
    expect(await main([...argv, '--', 'node'], w.deps)).toBe(0)
    expect(times).toEqual([5000, 1000, 5000])
  })

  it('runs the --on-change command and keeps the process', async () => {
    const w = world()
    const children = livingChildren(w)
    sleeps(w, n => {
      if (n === 1) changeDatabase(w)
      if (n === 2) children[0]!.emit('exit', 0, null)
    })
    const argv = ['run', '-e', 'production', '--watch', '--on-change', 'touch reload', '--', 'node']
    expect(await main(argv, w.deps)).toBe(0)
    expect(w.spawned.map(s => s.command)).toEqual(['node', 'touch reload'])
    expect(w.err.text).toContain('Till: DATABASE_URL changed. Run touch reload.')
  })

  it('masks the secrets in the output of the --on-change command', async () => {
    const w = world()
    const children = livingChildren(w)
    const stdio: unknown[] = []
    const spawn = w.deps.spawn
    w.deps.spawn = (command, args, options) => {
      stdio.push(options.stdio)
      const child = spawn(command, args, options) as unknown as Child
      if (options.shell === true) child.stdout.end(`${SECRETS['aws-sm://acme/app#stripe']}\n`)
      return child as unknown as ReturnType<Deps['spawn']>
    }
    sleeps(w, n => {
      if (n === 1) changeDatabase(w)
      if (n === 2) setTimeout(() => children[0]!.emit('exit', 0, null), 5)
      if (n > 2) children[0]!.emit('exit', 0, null)
    })
    const argv = ['run', '-e', 'production', '--watch', '--redact', '--on-change', 'print']
    expect(await main([...argv, '--', 'node'], w.deps)).toBe(0)
    expect(stdio).toEqual(Array(2).fill(['inherit', 'pipe', 'pipe']))
    expect(w.out.text).toBe('[till:STRIPE_SECRET_KEY]\n')
  })

  it('keeps the old values when the new values do not pass', async () => {
    const w = world()
    const children = livingChildren(w)
    sleeps(w, n => {
      if (n === 1) {
        changeDatabase(w)
        delete SECRETS['aws-sm://acme/app#stripe']
      }
      if (n === 2) children[0]!.emit('exit', 0, null)
    })
    try {
      expect(await main(['run', '-e', 'production', '--watch', '--', 'node'], w.deps)).toBe(0)
    } finally {
      SECRETS['aws-sm://acme/app#stripe'] = 'sk_live_51HxQabcdefghijklmnop'
    }
    expect(w.spawned).toHaveLength(1)
    expect(w.err.text).toContain(
      'Till: DATABASE_URL changed, but 3 of 4 keys pass. 1 problem. The command keeps the old values.',
    )
  })

  it('says when the command cannot start, and gives the exit code of a shell', async () => {
    for (const [code, expected] of [
      ['ENOENT', 127],
      ['EACCES', 126],
    ] as const) {
      const w = world()
      const children = livingChildren(w)
      const started = main(['run', '-e', 'production', '--quiet', '--', 'nope'], w.deps)
      await new Promise(resolve => setTimeout(resolve, 20))
      children[0]!.emit('error', Object.assign(new Error(`spawn nope ${code}`), { code }))
      expect(await started).toBe(expected)
      expect(w.err.text).toBe(`till run: nope cannot start (${code})\n`)
    }
  })

  it('does not end when a signal cannot reach a command that runs', async () => {
    const w = world()
    const children = livingChildren(w)
    const started = main(['run', '-e', 'production', '--', 'node'], w.deps)
    await new Promise(resolve => setTimeout(resolve, 20))
    const child = children[0]! as Child & { pid?: number }
    child.pid = 7
    child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }))
    child.emit('exit', 5, null)
    expect(await started).toBe(5)
  })

  it('reads the values again at the next interval after a store error', async () => {
    const w = world()
    const children = livingChildren(w)
    sleeps(w, n => {
      if (n === 1) {
        changeDatabase(w)
        delete SECRETS['aws-sm://acme/app#stripe']
      }
      if (n === 2) SECRETS['aws-sm://acme/app#stripe'] = 'sk_live_51HxQabcdefghijklmnop'
      if (n === 4) children[1]!.emit('exit', 0, null)
      if (n > 8) children[0]!.emit('exit', 9, null)
    })
    try {
      expect(await main(['run', '-e', 'production', '--watch', '--', 'node'], w.deps)).toBe(0)
    } finally {
      SECRETS['aws-sm://acme/app#stripe'] = 'sk_live_51HxQabcdefghijklmnop'
    }
    expect(w.spawned).toHaveLength(2)
    expect(w.err.text).toContain('Till: DATABASE_URL changed. Restart node')
  })

  it('does not restart for a key that the store did not describe one time', async () => {
    const w = world()
    const children = livingChildren(w)
    const describe = w.aws.provider.describe
    let failing = false
    w.aws.provider.describe = async (references, context) => {
      const answers = await describe(references, context)
      if (failing)
        answers.set('aws-sm://acme/app#stripe', {
          ok: false,
          error: storeError('unavailable', 'x'),
        })
      return answers
    }
    const changed = () => w.err.text.match(/Till: .* changed/g)
    sleeps(w, n => {
      failing = n === 1
      if (n === 1) changeDatabase(w)
      if (n === 4) children.at(-1)!.emit('exit', 0, null)
    })
    expect(await main(['run', '-e', 'production', '--watch', '--', 'node'], w.deps)).toBe(0)
    expect(changed()).toEqual(['Till: DATABASE_URL changed'])
  })

  it('does nothing when no version changes', async () => {
    const w = world()
    const children = livingChildren(w)
    const times = sleeps(w, n => {
      if (n === 2) children[0]!.emit('exit', 0, null)
    })
    expect(await main(['run', '-e', 'production', '--watch', '--', 'node'], w.deps)).toBe(0)
    expect(times).toEqual([60_000, 60_000])
    expect(w.spawned).toHaveLength(1)
  })

  it('gives a signal to the command that runs now, and then removes its handlers', async () => {
    const w = world()
    const children = livingChildren(w)
    const before = process.listenerCount('SIGHUP')
    const started = main(['run', '-e', 'production', 'node', 'app.js'], w.deps)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(w.spawned).toMatchObject([{ command: 'node', args: ['app.js'] }])
    expect(process.listenerCount('SIGHUP')).toBe(before + 1)
    const signals: (string | undefined)[] = []
    children[0]!.kill = signal => void signals.push(signal)
    for (const listener of process.listeners('SIGHUP').slice(before)) listener('SIGHUP')
    expect(signals).toEqual(['SIGHUP'])
    children[0]!.emit('exit', null, 'SIGHUP')
    expect(await started).toBe(129)
    expect(process.listenerCount('SIGHUP')).toBe(before)
  })

  it('ends with the exit code of the command, or 128 plus the signal', async () => {
    const codes: [number | null, string | null, number][] = [
      [3, null, 3],
      [null, 'SIGTERM', 143],
      [null, 'SIGINT', 130],
      [null, 'SIGUSR2', 129],
      [null, null, 1],
    ]
    for (const [code, signal, expected] of codes) {
      const w = world()
      const children = livingChildren(w)
      const started = main(['run', '-e', 'production', '--', 'node'], w.deps)
      await new Promise(resolve => setTimeout(resolve, 20))
      children[0]!.emit('exit', code, signal)
      expect(await started).toBe(expected)
    }
  })
})

describe('till gen, in more detail', () => {
  it('says that a manifest with no gen section needs one', async () => {
    writeManifest(MANIFEST.slice(0, MANIFEST.indexOf('gen:')))
    const w = world()
    expect(await main(['gen'], w.deps)).toBe(1)
    expect(w.err.text).toContain('till.yml has no gen section. Add one, for example:')
  })

  it('writes each file once, then says that it is current', async () => {
    const first = world()
    expect(await main(['gen'], first.deps)).toBe(0)
    expect(first.out.text).toContain('wrote src/till.gen.ts')
    expect(first.out.text).toContain('wrote lib/till.rb')
    const again = world()
    expect(await main(['gen'], again.deps)).toBe(0)
    expect(again.out.text).toContain('src/till.gen.ts is current')
    expect(again.out.text).not.toContain('wrote')
    const check = world()
    expect(await main(['gen', '--check'], check.deps)).toBe(0)
    expect(check.out.text).toContain('lib/till.rb is current')
  })

  it('writes nothing with --check, and names each file that is not current', async () => {
    const w = world()
    expect(await main(['gen', '--check'], w.deps)).toBe(1)
    expect(w.out.text).toContain('src/till.gen.ts is not current: run `till gen`')
    expect(w.out.text).toContain('lib/till.rb is not current: run `till gen`')
    expect(existsSync(join(dir, 'src/till.gen.ts'))).toBe(false)
  })
})

describe('till scan, in more detail', () => {
  const build = async (text: string) => {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(dir, 'dist'))
    writeFileSync(join(dir, 'dist', 'app.js'), text)
  }
  const stripe = 'sk_live_51HxQabcdefghijklmnop'

  it('needs a directory', async () => {
    const w = world()
    expect(await main(['scan'], w.deps)).toBe(2)
    expect(w.err.text).toContain('till scan needs a directory: till scan dist')
  })

  it('fails when the path is not a directory', async () => {
    writeFileSync(join(dir, 'file.txt'), 'x')
    const w = world()
    expect(await main(['scan', 'file.txt'], w.deps)).toBe(1)
    expect(w.err.text).toContain('file.txt is not a directory')
    expect(await main(['scan', 'nowhere'], w.deps)).toBe(1)
  })

  it('counts the secret values of a clean build', async () => {
    await build('const mode = "hosted"')
    const w = world()
    expect(await main(['scan', 'dist', '-e', 'production'], w.deps)).toBe(0)
    expect(w.out.text).toBe('[till] scan of dist: 2 secret values, 0 found\n')
  })

  it('reads the secret values from the env with --from-env, and not from a store', async () => {
    await build(`const k = "${stripe}"`)
    const w = world({ STRIPE_SECRET_KEY: stripe })
    expect(await main(['scan', 'dist', '--from-env'], w.deps)).toBe(1)
    expect(w.aws.calls.resolve + w.op.calls.resolve).toBe(0)
    expect(w.err.text).toContain('[till] scan of dist: 1 secret value found')
    expect(w.err.text).toContain('✗ STRIPE_SECRET_KEY (secret) in app.js\n')
    expect(w.err.text).toContain('rotate the key.')
    noValueIn(w.all())
  })

  it('reads the secret values from the env under till run', async () => {
    await build(`const k = "${stripe}"`)
    const w = world({ TILL_RUN: '1', STRIPE_SECRET_KEY: stripe })
    expect(await main(['scan', 'dist'], w.deps)).toBe(1)
    expect(w.aws.calls.resolve + w.op.calls.resolve).toBe(0)
  })

  it('does not scan a value of the env that is shorter than the minimum', async () => {
    await build('const k = "abc"')
    const w = world({ TILL_RUN: '1', WEB_CONCURRENCY: 'abc', DATABASE_URL: 'abc' })
    expect(await main(['scan', 'dist'], w.deps)).toBe(0)
    expect(w.out.text).toContain('0 secret values, 0 found')
  })

  it('fails when a store does not give a secret value, and names the key', async () => {
    await build('const mode = "hosted"')
    const w = world()
    delete SECRETS['aws-sm://acme/app#stripe']
    try {
      expect(await main(['scan', 'dist', '-e', 'production'], w.deps)).toBe(1)
    } finally {
      SECRETS['aws-sm://acme/app#stripe'] = stripe
    }
    expect(w.out.text).toBe('[till] scan of dist: 1 secret value, 0 found\n')
    expect(w.err.text).toBe(
      '[till] 1 secret value cannot be read, so the scan did not look for it:\n' +
        '  ✗ STRIPE_SECRET_KEY  aws-sm://acme/app#stripe is not in the store\n',
    )
  })

  it('says that it does not look for a short value', async () => {
    await build('const k = "abc"')
    const w = world({ STRIPE_SECRET_KEY: 'abc', DATABASE_URL: 'abc' })
    expect(await main(['scan', 'dist', '--from-env'], w.deps)).toBe(0)
    expect(w.err.text).toBe(
      '[till] 2 secret values are shorter than 8 characters. The scan does not look for them.\n',
    )
    const one = world({ STRIPE_SECRET_KEY: 'abc' })
    expect(await main(['scan', 'dist', '--from-env'], one.deps)).toBe(0)
    expect(one.err.text).toContain(
      '1 secret value is shorter than 8 characters. The scan does not look for it.',
    )
  })

  it('names the form of a value that is not plain text', async () => {
    await build(
      `const k = "${encodeURIComponent('postgres://app:hunter2-long-password@db.internal:5432/app')}"`,
    )
    const w = world()
    expect(await main(['scan', 'dist', '-e', 'production'], w.deps)).toBe(1)
    expect(w.err.text).toContain('✗ DATABASE_URL (secret) in app.js (url-encoded)\n')
  })
})

describe('the token of a target', () => {
  const heroku = 'https://api.heroku.com/apps/acme-prod/config-vars'
  const withToken = (token: string) =>
    MANIFEST.replace('token: env:HEROKU_API_KEY', `token: ${token}`)

  it('can be a reference to a store', async () => {
    writeManifest(withToken('op://Dev/App/stripe'))
    const w = world({}, { [`GET ${heroku}`]: {} })
    let auth = ''
    const inner = w.deps.fetch
    w.deps.fetch = (async (url: string, init?: RequestInit) => {
      auth = String((init?.headers as Record<string, string>).Authorization)
      return inner(url, init)
    }) as typeof fetch
    expect(await main(['sync', 'heroku', '-e', 'production', '--plan'], w.deps)).toBe(0)
    expect(auth).toBe(`Bearer ${SECRETS['op://Dev/App/stripe']}`)
    noValueIn(w.all())
  })

  it('fails when the store cannot give the token', async () => {
    writeManifest(withToken('op://Dev/App/missing'))
    const w = world()
    expect(await main(['sync', 'heroku', '-e', 'production', '--plan'], w.deps)).toBe(1)
    expect(w.err.text).toContain('target heroku: the token cannot be read: ')
    expect(w.err.text).toContain('op://Dev/App/missing is not in the store')
  })
})

describe('a key with no value in an environment', () => {
  const optional = `version: 1
environments:
  development:
    local: true
  production: {}
keys:
  OPT:
    kind: server
    optional: true
    production: aws-sm://acme/app#web
`

  it('shows a dot for an optional key that has no value', async () => {
    writeManifest(optional)
    const w = world()
    expect(await main(['status'], w.deps)).toBe(0)
    expect(w.out.text).toMatch(/OPT +server +string +· +aws-sm/)
  })

  it('has no value to reveal', async () => {
    writeManifest(optional)
    const w = world()
    expect(await main(['get', 'OPT', '-e', 'development', '--reveal'], w.deps)).toBe(1)
    expect(w.err.text).toBe('OPT: no value\n')
    expect(w.out.text).toBe('')
  })
})

describe('the sync plan, in more detail', () => {
  const desired = [{ key: 'A', kind: 'secret' as const, value: 'a', version: 'v2' }]

  it('names the old markers to remove, when the target has no record', async () => {
    const state = { names: new Set(['A', 'TILL_SYNC_0000000000000001']), record: null }
    const plan = await planSync('p', desired, state, { readsRecord: false, prune: false })
    expect(plan.marker.add).toMatch(/^TILL_SYNC_[0-9A-F]{16}$/)
    expect(plan.marker.remove).toEqual(['TILL_SYNC_0000000000000001'])
    expect(plan.change.map(d => d.key)).toEqual(['A'])
    expect(plan.note).toBeUndefined()
  })

  it('has nothing to write when the marker of the record is there', async () => {
    const marker = await markerName({ v: 1, env: 'p', keys: { A: 'v2' } })
    const state = { names: new Set(['A', marker]), record: null }
    const plan = await planSync('p', desired, state, { readsRecord: false, prune: true })
    expect(plan.same.map(d => d.key)).toEqual(['A'])
    expect(plan.marker).toEqual({ remove: [] })
    expect(plan.note).toContain('--prune removes nothing')
  })
})

describe('the redactor and a secret of more than one line', () => {
  const PEM = '-----BEGIN KEY-----\nMIIabcd\nEFGHijk\n-----END KEY-----'
  const secrets = [
    { key: 'PEM', value: PEM },
    { key: 'ONE', value: 'KEY--x' },
  ]

  it('masks it wherever the output is cut', () => {
    const text = `start\n${PEM}\nmiddle KEY--x ${PEM} end`
    for (let size = 1; size <= text.length; size++) {
      const mask = redactor(secrets)
      let out = ''
      for (let at = 0; at < text.length; at += size) out += mask.push(text.slice(at, at + size))
      out += mask.end()
      expect(out, `chunks of ${size}`).toBe('start\n[till:PEM]\nmiddle [till:ONE] [till:PEM] end')
    }
  })

  it('does not hold a line that no secret can start', () => {
    const mask = redactor(secrets)
    expect(mask.push('one\ntwo\n')).toBe('one\ntwo\n')
    expect(mask.push('-----BEGIN KEY-----\n')).toBe('')
    expect(mask.push('other\n')).toBe('-----BEGIN KEY-----\nother\n')
    expect(mask.end()).toBe('')
  })
})

describe('an answer or a token that is not good', () => {
  const heroku = ['sync', 'heroku', '-e', 'production', '--plan']

  it('does not show a token that an HTTP header cannot hold', async () => {
    for (const token of ['hk-token\nsecond', 'hk-token\u2026', 'hk-token\0']) {
      const w = world({ HEROKU_API_KEY: token })
      w.deps.fetch = (async (_url: string, init?: RequestInit) => {
        new Headers(init?.headers)
        return new Response('{}')
      }) as typeof fetch
      expect(await main(heroku, w.deps)).toBe(1)
      expect(w.all()).not.toContain('hk-token')
      expect(w.err.text).toContain(
        'target heroku: the token has a character that an HTTP header cannot hold',
      )
    }
  })

  it('takes a token with white space at its end, as an HTTP header does', async () => {
    const w = world({ HEROKU_API_KEY: 'hk-token\r\n' })
    expect(await main(heroku, w.deps)).toBe(0)
  })

  it('does not show the text of an answer that is not JSON', async () => {
    const w = world({ HEROKU_API_KEY: 'hk' })
    w.deps.fetch = (async () => new Response('sk_live_x"')) as typeof fetch
    expect(await main(heroku, w.deps)).toBe(1)
    expect(w.err.text).toBe(
      'till sync: TargetError: Heroku: read config vars: the API gave an answer that is not JSON\n',
    )
  })
})

describe('till init and a secret with a name that does not say so', () => {
  it('writes no value that looks like a secret', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'till-init-'))
    const w = world()
    w.deps.cwd = folder
    const secrets = {
      SMTP_PASS: 'hunter2',
      DB_PWD: 'hunter2',
      REDIS_URL: 'redis://:hunter2@cache:6379',
      MONGO_URI: 'mongodb://app:hunter2@db/app',
      STRIPE_SK: 'sk_live_hunter2',
      GH: 'ghp_hunter2',
      AWS_ID: 'AKIAHUNTER2',
      SESSION: 'eyJhbGciOiJIUzI1NiJ9.hunter2',
      CERT: '-----BEGIN PRIVATE KEY-----hunter2',
    }
    const settings = { API_HOST: 'https://api.acme.test', EMAIL_URL: 'https://x.test/a@b' }
    const entries = Object.entries({ ...secrets, ...settings })
    writeFileSync(join(folder, '.env'), entries.map(([k, v]) => `${k}=${v}\n`).join(''))
    expect(await main(['init', '--from', '.env'], w.deps)).toBe(0)
    const text = readFileSync(join(folder, 'till.yml'), 'utf8')
    expect(text + w.all()).not.toMatch(/hunter2/i)
    expect(text).toContain('default: https://api.acme.test')
    expect(w.out.text).toContain('9 secrets now have a reference')
  })
})

describe('till init and the value of a key', () => {
  /** Runs `till init --from .env` in a new folder. `text` is `undefined` with no till.yml. */
  async function initFrom(env: string) {
    const folder = mkdtempSync(join(tmpdir(), 'till-init-'))
    const w = world()
    w.deps.cwd = folder
    writeFileSync(join(folder, '.env'), env)
    const code = await main(['init', '--from', '.env'], w.deps)
    const file = join(folder, 'till.yml')
    const text = existsSync(file) ? readFileSync(file, 'utf8') : undefined
    return { code, text, keys: parseManifest(text ?? '').manifest?.keys, all: w.all() }
  }

  it.each([
    ['TZ', 'Asia/Tokyo'],
    ['GCP_REGION', 'asia-northeast1'],
    ['GCS_LOCATION', 'ASIA'],
    ['MARKET', 'ASIAPACIFIC'],
    ['DEFAULT_LOCALE', 'sk_SK'],
    ['LANG', 'sk_SK.UTF-8'],
    ['LANGUAGE', 'sk_SK:sk:en'],
    ['LOCALES', 'sk-sk,cs-cz,en-gb'],
    ['COMPASS_URL', 'https://compass.acme.test'],
    ['PASSENGER_LIMIT', '30'],
    ['BYPASS_CACHE', 'true'],
    ['FTP_PASSIVE', 'true'],
    ['ASSET_URL', 'http://localhost:5173/@vite/client'],
    ['NPM_REGISTRY', 'https://npm.acme.test:4873/npm/@acme'],
    ['LOGIN_URL', 'ssh://git@git.acme.test:22/acme/app.git'],
  ])('keeps the setting %s=%s as a server key with its value', async (name, value) => {
    const { keys } = await initFrom(`${name}=${value}\n`)
    expect(keys).toEqual([expect.objectContaining({ name, kind: 'server', default: value })])
  })

  it.each([
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln'],
    ['VITE_FIREBASE_API_KEY', 'AIzaSyExample'],
    ['VITE_DEV_SERVER', 'http://localhost:5173/@vite/client'],
  ])('keeps %s=%s public: its name and its value are for the browser', async (name, value) => {
    const { keys } = await initFrom(`${name}=${value}\n`)
    expect(keys).toEqual([expect.objectContaining({ name, kind: 'public', default: value })])
  })

  it.each([
    ['a password with a slash', 'CACHE_URL=redis://:hunt/er2@cache:6379'],
    ['a password with digits and a slash', 'CACHE_URL=redis://app:12/hunter2@cache:6379'],
    ['a password with a slash at its end', 'CACHE_URL=redis://app:12/@hunter2:6379'],
    ['a password with a slash and an @', 'CACHE_URL=https://app:12/@hunter2/@cache'],
    ['a password with a space', 'DB="postgres://app:hunter2 hunter2@db/app"'],
    ['a user name with an @', 'DB=postgres://app@db:hunter2@db.acme.test/app'],
    ['a scheme in capitals', 'DB=POSTGRES://app:hunter2@db/app'],
    ['a URL and a quotation mark with no end', 'DB="postgres://app:hunter2@db/app\nA=1'],
    ['a token and a quotation mark with no end', "STRIPE='sk_live_hunter2\nA=1"],
    ['a private key in a JSON text', `SA={"k":"-----BEGIN PRIVATE KEY-----\\nhunter2"}`],
    ['a JSON text of more than one line', `SA='{\n  "password": "hunter2"\n}'`],
    ['a file of more than one line', 'NPMRC="registry=https://r.test\n//r.test/:_auth=hunter2"'],
    ['a name with COM before PASSWORD', 'TELECOMPASSWORD=hunter2'],
    ['base64 text of two lines', 'BLOB="hunter2\nQQ=="'],
    ['a public name', 'NEXT_PUBLIC_API=https://app:hunter2@api.acme.test'],
    ['a public name and a key of a server', 'NEXT_PUBLIC_STRIPE=sk_live_hunter2'],
    ['a public name and more than one line', 'NEXT_PUBLIC_A="eyJhbGci\npassword: hunter2"'],
  ])('writes a reference for %s', async (_what, env) => {
    const { code, text, all } = await initFrom(`${env}\n`)
    expect(code).toBe(0)
    expect(text).toContain('    kind: secret\n')
    expect(text! + all).not.toContain('hunter2')
  })

  it.each([
    ['a key that is not in capitals', "db_password='hunter2'"],
    ['a key with a comment', "db_password='hunter2' # for the db"],
    ['a key with no marks', "db_password=hunter2\nlabel='x'"],
  ])('does not read %s into a value whose quotation mark has no end', async (_what, next) => {
    // A key name that is not in capitals is not valid in till.yml, so there is no file.
    const { code, text, all } = await initFrom(`MOTTO='tis the season\n${next}\n`)
    expect(code).toBe(1)
    expect(text).toBeUndefined()
    expect(all).not.toContain('hunter2')
  })

  it('reads the next lines apart when a quotation mark has no end', () => {
    expect(parseDotenv("MOTTO='tis the season\ndb-password='hunter2'\n# old: 'hunter2'")).toEqual([
      ['MOTTO', "'tis the season"],
    ])
    expect(parseDotenv(`A="open\nsay "hi"\nB="x\ny=1\nz=="`)).toEqual([
      ['A', '"open'],
      ['B', 'x\ny=1\nz=='],
    ])
  })
})

describe('parseDotenv, the quotation marks', () => {
  it('removes the marks before a comment, and reads a value of more than one line', () => {
    const text = [
      'A="sk_live_x" # the key',
      `B='b # c' # d`,
      'C="-----BEGIN KEY-----',
      'MIIabc==',
      '-----END KEY-----"',
      'D="a"b"',
      'E="open',
      'F=f',
      `G=it's # g`,
      'H=""',
    ].join('\n')
    expect(parseDotenv(text)).toEqual([
      ['A', 'sk_live_x'],
      ['B', 'b # c'],
      ['C', '-----BEGIN KEY-----\nMIIabc==\n-----END KEY-----'],
      ['D', 'a"b'],
      ['E', '"open'],
      ['F', 'f'],
      ['G', "it's"],
      ['H', ''],
    ])
  })
})

describe('the words of the command line', () => {
  it('does not read a value for an option that takes none', async () => {
    for (const argv of [
      ['sync', 'heroku', '--prune=false'],
      ['check', '--all=no'],
    ]) {
      const w = world({ HEROKU_API_KEY: 'hk' })
      expect(await main(argv, w.deps)).toBe(2)
      expect(w.err.text).toMatch(/--(prune|all) takes no value\n$/)
      expect(w.fetched).toEqual([])
    }
  })

  it('does not know a command with a name of Object.prototype', async () => {
    for (const command of ['constructor', 'toString', '__proto__']) {
      const w = world()
      expect(await main([command], w.deps)).toBe(2)
      expect(w.err.text).toBe(`till: unknown command "${command}". Run \`till help\`.\n`)
    }
  })

  it('reads each form of an option', () => {
    const spec = { flags: ['all'], values: ['env'], aliases: { e: 'env', a: 'all' } }
    const parsed = (...argv: string[]) => {
      const { flags, values, positionals, rest } = parseArgs(argv, spec)
      return [[...flags], Object.fromEntries(values), positionals, rest]
    }
    expect(parsed('x', '-e', 'p', '--all', '-', 'y')).toEqual([
      ['all'],
      { env: 'p' },
      ['x', '-', 'y'],
      undefined,
    ])
    expect(parsed('--env=a=b', '-a', '--', '--all', 'z')).toEqual([
      ['all'],
      { env: 'a=b' },
      [],
      ['--all', 'z'],
    ])
    expect(parsed('--env=')).toEqual([[], { env: '' }, [], undefined])
    expect(parsed('-e', '--all')).toEqual([[], { env: '--all' }, [], undefined])
    expect(() => parsed('--env')).toThrow('--env needs a value')
    expect(() => parsed('-x=1')).toThrow('unknown option -x=1')
  })
})
