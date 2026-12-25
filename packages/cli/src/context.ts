// What each command shares: the IO, the manifest, the environment and the providers.
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { awsSecretsManager, awsSsm } from '@till-ts/aws'
import { azureKeyVault } from '@till-ts/azure'
import type { ParsedValue, ProviderContext } from '@till-ts/core'
import type { EnvironmentModel, ManifestModel, Providers } from '@till-ts/core/manifest'
import {
  chooseEnvironment,
  contextFor,
  parseManifest,
  resolveEnvironment,
} from '@till-ts/core/manifest'
import { gcpSecretManager } from '@till-ts/gcp'
import { onePassword } from '@till-ts/1password'
import { vault } from '@till-ts/vault'
import pkg from '../package.json' with { type: 'json' }

// The release changes the version in package.json. The bundlers (tsup, bun, Vite) inline it.
export const VERSION: string = pkg.version
export const MANIFEST_NAME = 'till.yml'

export interface Writer {
  write(text: string): void
  isTTY?: boolean
}

export type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess

/** The world of the CLI. A test gives fakes. */
export interface Deps {
  stdout: Writer
  stderr: Writer
  cwd: string
  env: Record<string, string | undefined>
  providers: Providers
  spawn: Spawn
  fetch: typeof fetch
  now: () => number
  sleep: (ms: number) => Promise<void>
  random: () => number
}

export function defaultProviders(): Providers {
  return {
    op: onePassword(),
    'aws-sm': awsSecretsManager(),
    'aws-ssm': awsSsm(),
    vault: vault(),
    'gcp-sm': gcpSecretManager(),
    'azure-kv': azureKeyVault(),
  }
}

export function defaultDeps(): Deps {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    env: process.env,
    providers: defaultProviders(),
    spawn: nodeSpawn,
    fetch: globalThis.fetch,
    now: () => performance.now(),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    random: Math.random,
  }
}

/** An error for the user: the CLI prints the message and exits with the code. */
export class UsageError extends Error {
  constructor(
    message: string,
    readonly code = 2,
  ) {
    super(message)
  }
}

// Output.

export interface Style {
  ok: string
  bad: string
  warn: string
  wait: string
  dim(text: string): string
  bold(text: string): string
}

export function style(writer: Writer, env: Record<string, string | undefined>): Style {
  const color = Boolean(writer.isTTY) && !env.NO_COLOR && env.TERM !== 'dumb'
  const paint = (code: number) => (text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text)
  return {
    ok: paint(32)('✓'),
    bad: paint(31)('✗'),
    warn: paint(33)('!'),
    wait: paint(33)('…'),
    dim: paint(2),
    bold: paint(1),
  }
}

/** Rows as columns, two spaces apart. */
export function table(rows: string[][], indent = ''): string[] {
  if (rows.length === 0) return []
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(r => (r[i] ?? '').length)))
  return rows.map(
    r =>
      indent +
      r
        .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!)))
        .join('  ')
        .trimEnd(),
  )
}

export const plural = (n: number, word: string, many = `${word}s`) =>
  `${n} ${n === 1 ? word : many}`

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

// The manifest.

export interface Loaded {
  path: string
  dir: string
  manifest: ManifestModel
}

/** Finds till.yml in the directory or a parent, or at the path of `--manifest`. */
export function findManifest(
  cwd: string,
  option?: string,
  env?: Record<string, string | undefined>,
): string {
  const given = option ?? env?.TILL_MANIFEST
  if (given) {
    const path = resolve(cwd, given)
    if (!existsSync(path)) throw new UsageError(`${given} is not found`)
    return path
  }
  let dir = resolve(cwd)
  for (;;) {
    const path = join(dir, MANIFEST_NAME)
    if (existsSync(path)) return path
    const parent = dirname(dir)
    if (parent === dir)
      throw new UsageError(
        `no ${MANIFEST_NAME} in ${cwd} or a parent directory. Run \`till init\`.`,
      )
    dir = parent
  }
}

export function loadManifest(deps: Deps, option?: string): Loaded {
  const path = findManifest(deps.cwd, option, deps.env)
  const parsed = parseManifest(readFileSync(path, 'utf8'))
  if (!parsed.ok) {
    const lines = parsed.errors.map(e => `  ${e.code}  ${e.path ? `${e.path}: ` : ''}${e.message}`)
    throw new UsageError(`${path} is not valid:\n${lines.join('\n')}`, 1)
  }
  return { path, dir: dirname(path), manifest: parsed.manifest }
}

export interface Chosen extends Loaded {
  environment: EnvironmentModel
  how: 'option' | 'TILL_ENV' | 'default'
  context: ProviderContext
}

export function chooseEnv(deps: Deps, loaded: Loaded, option: string | undefined): Chosen {
  const chosen = chooseEnvironment(loaded.manifest, option, deps.env.TILL_ENV)
  if (!chosen.ok) throw new UsageError(chosen.error)
  return {
    ...loaded,
    environment: chosen.environment,
    how: chosen.how,
    context: contextFor(chosen.environment, deps.env),
  }
}

/** A manifest of one secret key, TOKEN, that has the reference in the environment. */
function tokenManifest(environment: EnvironmentModel, reference: ParsedValue): ManifestModel {
  const single = {
    version: 1 as const,
    environments: [environment],
    keys: [
      {
        name: 'TOKEN',
        kind: 'secret' as const,
        type: 'string' as const,
        optional: false,
        values_by_env: { [environment.name]: reference },
      },
    ],
    targets: [],
    gen: {},
  }
  return single as ManifestModel
}

/**
 * The token, if an HTTP header can hold it. The error of `fetch` for a bad header shows the header,
 * so this check comes first.
 */
function headerToken(token: string, what: string): string {
  if (/[^\t\x20-\x7e\x80-\xff]/.test(token.replace(/[\t\r\n ]+$/, '')))
    throw new UsageError(`${what}: the token has a character that an HTTP header cannot hold`, 1)
  return token
}

/** The text of a token in a target or in `live`: a reference, or `env:NAME`. */
export async function readToken(
  deps: Deps,
  chosen: Chosen,
  token: string,
  what: string,
): Promise<string> {
  if (token.startsWith('env:')) {
    const name = token.slice(4)
    const value = deps.env[name]
    if (!value) throw new UsageError(`${what}: the env var ${name} is not set`, 1)
    return headerToken(value, what)
  }
  const { parseValue } = await import('@till-ts/core')
  const parsed = parseValue(token)
  if (parsed.type !== 'reference')
    throw new UsageError(`${what}: the token must be a reference or env:NAME`, 1)
  const result = await resolveEnvironment(
    tokenManifest(chosen.environment, parsed),
    chosen.environment,
    deps.providers,
    chosen.context,
  )
  const key = result.keys[0]!
  if (key.status !== 'ok')
    throw new UsageError(
      `${what}: the token cannot be read: ${key.error?.message ?? key.status}`,
      1,
    )
  return headerToken(key.raw!, what)
}

/** A small reader of the options of one command. */
export interface Parsed {
  flags: Set<string>
  values: Map<string, string>
  positionals: string[]
  /** The words after `--`. */
  rest: string[] | undefined
}

interface ArgSpec {
  flags: string[]
  values: string[]
  aliases?: Record<string, string>
}

/** Reads the option at `at`. It gives the count of the words that it used after that word. */
function readOption(argv: string[], at: number, spec: ArgSpec, out: Parsed): number {
  const arg = argv[at]!
  const [rawName, inline] = arg.replace(/^--?/, '').split(/=(.*)/s, 2) as [
    string,
    string | undefined,
  ]
  const name = spec.aliases?.[rawName] ?? rawName
  if (spec.flags.includes(name)) {
    if (inline !== undefined) throw new UsageError(`--${name} takes no value`)
    out.flags.add(name)
    return 0
  }
  if (!spec.values.includes(name)) throw new UsageError(`unknown option ${arg}`)
  const value = inline ?? argv[at + 1]
  if (value === undefined) throw new UsageError(`--${name} needs a value`)
  out.values.set(name, value)
  return inline === undefined ? 1 : 0
}

export function parseArgs(argv: string[], spec: ArgSpec): Parsed {
  const out: Parsed = { flags: new Set(), values: new Map(), positionals: [], rest: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      out.rest = argv.slice(i + 1)
      break
    }
    if (arg.startsWith('-') && arg !== '-') i += readOption(argv, i, spec, out)
    else out.positionals.push(arg)
  }
  return out
}

/** Reads a file next to the manifest, or `undefined`. */
export function readIfThere(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined
}

export { parseInterval } from '@till-ts/core/manifest'
