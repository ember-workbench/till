import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Provider, Reference } from '@till-ts/core'
import { storeError } from '@till-ts/core'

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
        refs.map(r => [r.raw, { ok: false as const, error: storeError('denied', 'no access') }]),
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
})
