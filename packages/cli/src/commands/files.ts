// `till gen`, `till scan` and `till init`: the commands that read or write files.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve as resolvePath } from 'node:path'

import type { ScanFind, ScanSecret } from '@till-ts/core'
import { MIN_SCAN_LENGTH, scanText } from '@till-ts/core'
import type { KeyResult, Language } from '@till-ts/core/manifest'
import { GENERATORS, parseManifest, resolveEnvironment } from '@till-ts/core/manifest'

import type { Deps, Loaded, Parsed } from '../context.js'
import {
  MANIFEST_NAME,
  UsageError,
  chooseEnv,
  loadManifest,
  parseArgs,
  plural,
  style,
} from '../context.js'

type GenOutput = [Language, string]

/** The text that Till writes for a file, and whether the file holds it now. */
function genState(loaded: Loaded, [lang, path]: GenOutput) {
  const file = resolvePath(loaded.dir, path)
  const text = GENERATORS[lang](loaded.manifest)
  return { file, text, current: existsSync(file) && readFileSync(file, 'utf8') === text }
}

/** Reports one generated file. It gives true when the file is not current. */
function checkGenFile(deps: Deps, loaded: Loaded, output: GenOutput): boolean {
  const s = style(deps.stdout, deps.env)
  const { current } = genState(loaded, output)
  deps.stdout.write(
    `  ${current ? s.ok : s.bad} ${output[1]}${current ? ' is current' : ' is not current: run `till gen`'}\n`,
  )
  return !current
}

/** Writes one generated file when it is not current. It gives false: nothing is stale. */
function writeGenFile(deps: Deps, loaded: Loaded, output: GenOutput): boolean {
  const s = style(deps.stdout, deps.env)
  const { file, text, current } = genState(loaded, output)
  if (current) deps.stdout.write(`  ${s.ok} ${output[1]} is current\n`)
  else {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    deps.stdout.write(`  ${s.ok} wrote ${output[1]}\n`)
  }
  return false
}

export async function gen(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['check'],
    values: ['manifest'],
    aliases: { f: 'manifest' },
  })
  const loaded = loadManifest(deps, args.values.get('manifest'))
  const outputs = Object.entries(loaded.manifest.gen) as [Language, string][]
  if (outputs.length === 0) {
    deps.stderr.write(
      'till.yml has no gen section. Add one, for example:\n\ngen:\n  ts: app/till.gen.ts\n  ruby: config/till.rb\n  python: myapp/till_gen.py\n',
    )
    return 1
  }
  const handle = args.flags.has('check') ? checkGenFile : writeGenFile
  const stale = outputs.filter(output => handle(deps, loaded, output))
  return stale.length > 0 ? 1 : 0
}

const SKIP = new Set(['node_modules', '.git'])
const MAX_FILE = 64 * 1024 * 1024

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

/** Scans each file under a directory. Exported for the Vite plugin. */
export function scanDirectory(dir: string, secrets: ScanSecret[], base = dir): ScanFind[] {
  const finds: ScanFind[] = []
  for (const file of walk(dir)) {
    if (statSync(file).size > MAX_FILE) continue
    finds.push(...scanText(readFileSync(file, 'utf8'), relative(base, file), secrets))
  }
  return finds
}

/** The secret values for the scan, and the keys whose store gave an error. */
interface SecretValues {
  secrets: ScanSecret[]
  unread: KeyResult[]
}

/** The secret values that the scan looks for: from the env under `till run`, else from the stores. */
async function secretsToScan(deps: Deps, loaded: Loaded, args: Parsed): Promise<SecretValues> {
  const secretKeys = loaded.manifest.keys.filter(k => k.kind === 'secret')
  // Under `till run` the values are in the env already: no store is read again.
  if (args.flags.has('from-env') || deps.env.TILL_RUN === '1')
    return {
      secrets: secretKeys
        .filter(k => deps.env[k.name] !== undefined)
        .map(k => ({ key: k.name, value: deps.env[k.name]! })),
      unread: [],
    }
  const chosen = chooseEnv(deps, loaded, args.values.get('env'))
  const result = await resolveEnvironment(
    loaded.manifest,
    chosen.environment,
    deps.providers,
    chosen.context,
    { keys: secretKeys.map(k => k.name) },
  )
  return {
    secrets: result.keys
      .filter(r => r.raw !== undefined)
      .map(r => ({ key: r.key.name, value: r.raw! })),
    unread: result.keys.filter(r => r.status === 'error'),
  }
}

/** Says which values the scan does not look for: the short ones, and those with a store error. */
function printGaps(deps: Deps, short: number, unread: KeyResult[]): void {
  const it = (n: number) => (n === 1 ? 'it' : 'them')
  if (short > 0)
    deps.stderr.write(
      `[till] ${plural(short, 'secret value')} ${short === 1 ? 'is' : 'are'} shorter than ${MIN_SCAN_LENGTH} characters. The scan does not look for ${it(short)}.\n`,
    )
  if (unread.length === 0) return
  const s = style(deps.stderr, deps.env)
  deps.stderr.write(
    `[till] ${plural(unread.length, 'secret value')} cannot be read, so the scan did not look for ${it(unread.length)}:\n`,
  )
  for (const r of unread)
    deps.stderr.write(`  ${s.bad} ${r.key.name}  ${r.error?.message ?? 'no value'}\n`)
}

function printFinds(deps: Deps, dir: string, finds: ScanFind[]): void {
  const s = style(deps.stdout, deps.env)
  deps.stderr.write(`[till] scan of ${dir}: ${plural(finds.length, 'secret value')} found\n`)
  for (const find of finds)
    deps.stderr.write(
      `  ${s.bad} ${find.key} (secret) in ${find.file}${find.form === 'text' ? '' : ` (${find.form})`}\n`,
    )
  deps.stderr.write(
    'Remove the value from browser code. If an older build shipped it, rotate the key.\n',
  )
}

export async function scan(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['from-env'],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const dir = args.positionals[0]
  if (!dir) throw new UsageError('till scan needs a directory: till scan dist')
  const root = resolvePath(deps.cwd, dir)
  if (!existsSync(root) || !statSync(root).isDirectory())
    throw new UsageError(`${dir} is not a directory`, 1)
  const loaded = loadManifest(deps, args.values.get('manifest'))
  const { secrets, unread } = await secretsToScan(deps, loaded, args)
  const checked = secrets.filter(s => s.value.length >= MIN_SCAN_LENGTH)
  printGaps(deps, secrets.length - checked.length, unread)
  const finds = scanDirectory(root, checked)
  if (finds.length === 0) {
    deps.stdout.write(`[till] scan of ${dir}: ${plural(checked.length, 'secret value')}, 0 found\n`)
    return unread.length > 0 ? 1 : 0
  }
  printFinds(deps, dir, finds)
  return 1
}

const SECRET_WORDS =
  /(SECRET|PASSW|(?<!COM|BY)PASS(?!ENGER|IVE)|PWD|TOKEN|PRIVATE|CREDENTIAL|API_KEY|ACCESS_KEY|_KEY$|^DATABASE_URL$|_DSN$|AUTH)/
const PUBLIC_WORDS = /(PUBLIC|PUBLISHABLE|^VITE_|^NEXT_PUBLIC_|^EMBER_)/

// The start of a value that is secret: a password in a URL, a JWT, and the prefixes of the keys of
// common services. The case counts: `Asia/Tokyo` and the locale `sk_SK.UTF-8` are not secret.
const SECRET_START =
  /^["']?([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s:]*:.+@|eyJ|(sk|rk|whsec)[_-](?![Ss][Kk][.,:;@])\S{8}|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|ASIA[A-Z0-9]{12}|AIza)/
// A key or a certificate, and each value of more than one line: it can hold a file with a secret.
const SECRET_PART = /-----BEGIN |\n/
// `http://localhost:5173/@vite/client`: a port and a path, not a password.
const PORT_PATH = /^(https?|wss?):\/\/[^/\s@:]+:\d{1,5}\/([^\s@]*\/)?@[^@]*$/
// A JWT or a Google key. With a public name it is for the browser, as in Supabase and Firebase.
const BROWSER_VALUE = /^(eyJ|AIza)\S*$/

export interface Guess {
  name: string
  kind: 'secret' | 'server' | 'public'
  type: 'string' | 'int' | 'bool' | 'url'
}

const looksSecret = (value: string) =>
  SECRET_PART.test(value) || (SECRET_START.test(value) && !PORT_PATH.test(value))

const isForBrowser = (name: string, value: string) =>
  PUBLIC_WORDS.test(name) && BROWSER_VALUE.test(value)

function guessKind(name: string, value: string): Guess['kind'] {
  // A value that looks like a secret wins: `till init` writes the other values to till.yml.
  if (looksSecret(value) && !isForBrowser(name, value)) return 'secret'
  if (PUBLIC_WORDS.test(name)) return 'public'
  return SECRET_WORDS.test(name) ? 'secret' : 'server'
}

/** A first guess of the kind and the type of an env var, from its name and its value. */
export function guess(name: string, value: string): Guess {
  const kind = guessKind(name, value)
  const type = /^-?[0-9]+$/.test(value)
    ? 'int'
    : /^(true|false)$/i.test(value)
      ? 'bool'
      : /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)
        ? 'url'
        : 'string'
  return { name, kind, type }
}

const DOTENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/
// The start of a line with a key in capitals. A line of a PEM key can also end with `=`, and the last
// line of a base64 text with `=="`.
const DOTENV_KEY = /^\s*(?:export\s+)?[A-Z][A-Z0-9_]*\s*=(?!=?$|=["']$)/
const QUOTED = /^(["'])([\s\S]*?)\1\s*(?:#.*)?$/
// In a value of more than one line, the first mark is the end, as in the dotenv packages.
const QUOTED_LINES = /^(["'])((?:(?!\1)[\s\S])*)\1\s*(?:#.*)?$/

/** The value of a quoted text and the count of the next lines that it uses, or `undefined`. */
function readQuoted(first: string, next: string[]): { value: string; used: number } | undefined {
  if (!/^["']/.test(first)) return undefined
  let text = first
  for (let used = 0; used <= next.length; used++) {
    const match = (used === 0 ? QUOTED : QUOTED_LINES).exec(text)
    if (match) return { value: match[2]!, used }
    // A new key starts here: the quotation mark did not start a value of more than one line.
    if (used < next.length && DOTENV_KEY.test(next[used]!)) return undefined
    text += `\n${next[used]}`
  }
  return undefined
}

/** The names and the values of a .env file. */
export function parseDotenv(text: string): [string, string][] {
  const out: [string, string][] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = DOTENV_LINE.exec(lines[i]!)
    if (!match) continue
    const first = match[2] ?? ''
    const quoted = readQuoted(first, lines.slice(i + 1))
    out.push([match[1]!, quoted ? quoted.value : first.replace(/\s+#.*$/, '')])
    i += quoted?.used ?? 0
  }
  return out
}

const yamlText = (value: string) =>
  /^[A-Za-z0-9_./:@-]+$/.test(value) && !/^(true|false|null|yes|no|on|off|~)$/i.test(value)
    ? value
    : JSON.stringify(value)

const HEAD_LINES = [
  '# till.yml: the contract of the env of this app. It holds references to stores, never secret values.',
  '# Docs: https://ember-workbench.dev/till/guide/manifest.html',
  'version: 1',
  '',
  'environments:',
  '  development: { local: true }   # literal secrets are permitted only here',
  '  production: {}',
  '',
  'keys:',
]

const exampleKeyLines = (app: string) => [
  '  DATABASE_URL:',
  '    kind: secret',
  '    type: url',
  `    development: postgres://localhost/${app}_dev`,
  `    production: aws-sm://${app}/production#database_url`,
  '',
  '  WEB_CONCURRENCY:',
  '    kind: server',
  '    type: int',
  '    default: 2',
  '',
]

/** The app name and the 1Password vault of the references that `till init` writes. */
interface Names {
  app: string
  vault: string
}

/** The lines of one key of a .env file. A secret gets references, and the others a default. */
function envKeyLines([name, value]: [string, string], names: Names): string[] {
  const { app, vault } = names
  const g = guess(name, value)
  const lines = [`  ${name}:`, `    kind: ${g.kind}`]
  if (g.type !== 'string') lines.push(`    type: ${g.type}`)
  if (g.kind === 'secret')
    lines.push(
      `    development: op://${vault}/${app}/${name.toLowerCase()}`,
      `    production: aws-sm://${app}/production#${name.toLowerCase()}`,
    )
  else lines.push(`    default: ${yamlText(value)}`)
  lines.push('')
  return lines
}

/** The key lines of a .env file, and the count of its secrets. */
function fromEnvFile(deps: Deps, from: string, names: Names): { lines: string[]; secrets: number } {
  const file = resolvePath(deps.cwd, from)
  if (!existsSync(file)) throw new UsageError(`${from} is not found`, 1)
  const entries = parseDotenv(readFileSync(file, 'utf8'))
  const lines = entries.flatMap(entry => envKeyLines(entry, names))
  const secrets = entries.filter(([name, value]) => guess(name, value).kind === 'secret').length
  return { lines: entries.length === 0 ? ['  {}'] : lines, secrets }
}

function initMessage(text: string, from: string | undefined, secrets: number): string {
  const wrote = `Wrote ${MANIFEST_NAME}${from ? ` from ${from}: ${plural(text.split('\n    kind:').length - 1, 'key')}` : ''}.\n`
  if (secrets === 0)
    return `${wrote}Next: change the references to your stores, then run \`till check\`.\n`
  return `${wrote}${plural(secrets, 'secret')} now ${secrets === 1 ? 'has' : 'have'} a reference, not the value from ${from}. Put each value in the store, then run \`till check\`.\nThen delete ${from}: till.yml replaces it.\n`
}

export async function init(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, { flags: ['force'], values: ['from', 'vault'] })
  const path = join(deps.cwd, MANIFEST_NAME)
  if (existsSync(path) && !args.flags.has('force'))
    throw new UsageError(`${MANIFEST_NAME} is there already. Use --force to write over it.`, 1)
  const app = deps.cwd.split(/[\\/]/).pop() || 'app'
  const from = args.values.get('from')
  const keys = from
    ? fromEnvFile(deps, from, { app, vault: args.values.get('vault') ?? 'Development' })
    : { lines: exampleKeyLines(app), secrets: 0 }
  const text = [...HEAD_LINES, ...keys.lines, 'gen:', '  ts: till.gen.ts', ''].join('\n')
  if (!parseManifest(text).ok)
    throw new Error('till init wrote a manifest that is not valid. This is a bug.')
  writeFileSync(path, text)
  deps.stdout.write(initMessage(text, from, keys.secrets))
  return 0
}
