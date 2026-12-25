// `till status`, `till get` and `till doctor`: read-only views. No value is printed, except
// `till get --reveal` (a secret only in a local environment).
import { existsSync, readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

import type { Provider, ProviderContext, Scheme } from '@till-ts/core'
import { STORE_NAMES, shortReference } from '@till-ts/core'
import { GENERATORS, resolveEnvironment, sourceOf } from '@till-ts/core/manifest'
import type { KeyResult, Language, LiveModel, ManifestModel } from '@till-ts/core/manifest'

import type { Chosen, Deps, Loaded, Style } from '../context.js'
import {
  UsageError,
  VERSION,
  chooseEnv,
  findManifest,
  loadManifest,
  parseArgs,
  plural,
  style,
  table,
} from '../context.js'
import { header } from './report.js'

const label = (scheme: string) => scheme

type Out = (line?: string) => void

/** The text of one cell of the key table: the store of the key in one environment. */
function sourceCell(key: ManifestModel['keys'][number], environment: string): string {
  const source = sourceOf(key, environment)
  if (source.type === 'reference') return label(source.reference.scheme)
  if (source.type !== 'none') return source.type
  return key.optional ? '·' : '—'
}

function keyTable(manifest: ManifestModel): string[] {
  const envs = manifest.environments.map(e => e.name + (e.local ? '*' : ''))
  const rows = [['KEY', 'KIND', 'TYPE', ...envs]]
  for (const key of manifest.keys)
    rows.push([
      key.name,
      key.kind,
      key.type,
      ...manifest.environments.map(e => sourceCell(key, e.name)),
    ])
  return table(rows, '  ')
}

function targetLines(manifest: ManifestModel): string[] {
  return table(
    manifest.targets.map(t => [
      t.name,
      t.type,
      Object.entries(t.environments)
        .map(([a, b]) => `${a} → ${b}`)
        .join(', '),
      `kinds: ${t.kinds.join(', ')}`,
    ]),
    '  ',
  )
}

function liveLine(live: LiveModel): string {
  const events = live.events ? ` · events: ${live.events}` : ''
  return `Live: ${live.publish} · ${live.url} · every ${live.interval / 1000} s${events}`
}

/** True when the file of a generated module is there and holds the text that Till writes now. */
function isCurrent(loaded: Loaded, lang: Language, path: string): boolean {
  const file = resolvePath(loaded.dir, path)
  return existsSync(file) && readFileSync(file, 'utf8') === GENERATORS[lang](loaded.manifest)
}

function genLines(loaded: Loaded, s: Style): string[] {
  const gen = Object.entries(loaded.manifest.gen) as [Language, string][]
  return gen.map(([lang, path]) => {
    const current = isCurrent(loaded, lang, path)
    return `  ${current ? s.ok : s.warn} ${lang.padEnd(6)} ${path}${current ? '' : '  (not current: run `till gen`)'}`
  })
}

async function versionLines(deps: Deps, chosen: Chosen, s: Style): Promise<string[]> {
  const result = await resolveEnvironment(
    chosen.manifest,
    chosen.environment,
    deps.providers,
    chosen.context,
    { describeOnly: true },
  )
  return [
    `Versions in ${chosen.environment.name} (no value is read)`,
    ...table(
      result.keys.map(r => [
        r.status === 'error' ? s.bad : s.ok,
        r.key.name,
        r.version ?? r.error?.message ?? '',
      ]),
      '  ',
    ),
  ]
}

/** Writes a blank line, then a title and some lines, unless there are no lines. */
function section(out: Out, title: string | undefined, lines: string[]): void {
  if (lines.length === 0) return
  out()
  if (title) out(title)
  for (const line of lines) out(line)
}

export async function status(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['versions'],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const loaded = loadManifest(deps, args.values.get('manifest'))
  const { manifest } = loaded
  const s = style(deps.stdout, deps.env)
  const out: Out = (line = '') => deps.stdout.write(`${line}\n`)
  out(
    `till ${VERSION} · ${loaded.path} · ${plural(manifest.environments.length, 'environment')} · ${plural(manifest.keys.length, 'key')} · ${plural(manifest.targets.length, 'target')}`,
  )
  section(out, undefined, keyTable(manifest))
  out(
    s.dim(
      '  * local: literal secrets are permitted. · optional, no value. — no value: `till check` fails.',
    ),
  )
  const targets = manifest.targets.length > 0 ? targetLines(manifest) : []
  section(out, 'Targets', targets)
  section(out, undefined, manifest.live ? [liveLine(manifest.live)] : [])
  section(out, 'Generated code', genLines(loaded, s))
  if (args.flags.has('versions')) {
    const chosen = chooseEnv(deps, loaded, args.values.get('env'))
    section(out, undefined, await versionLines(deps, chosen, s))
  }
  return 0
}

/** Where the value of a key comes from, for `till get`. */
function whereOf(source: KeyResult['source'], key: KeyResult['key']): string {
  if (source.type === 'reference')
    return `${source.reference.scheme}  ${shortReference(source.reference)}`
  if (source.type === 'default' && key.kind !== 'secret') return `default  ${source.value}`
  return source.type
}

/** Throws when `--reveal` would print a secret of an environment that is not local. */
function assertRevealable(chosen: Chosen, name: string, key: KeyResult['key']): void {
  if (key.kind === 'secret' && !chosen.environment.local)
    throw new UsageError(
      `${name} is a secret, and ${chosen.environment.name} is not local. Till prints a secret only in a local environment.`,
      1,
    )
}

function printReveal(deps: Deps, name: string, r: KeyResult): number {
  if (r.status !== 'ok' || r.raw === undefined) {
    deps.stderr.write(`${name}: ${r.error?.message ?? r.invalid ?? 'no value'}\n`)
    return 1
  }
  deps.stdout.write(`${r.raw}\n`)
  return 0
}

function printSource(deps: Deps, chosen: Chosen, r: KeyResult): number {
  const { key } = r
  const rows = [
    ['source', whereOf(r.source, key)],
    ['version', r.version ?? r.error?.message ?? '—'],
    [
      'value',
      key.kind === 'secret' && !chosen.environment.local
        ? 'hidden'
        : 'hidden: use --reveal to print it',
    ],
  ]
  deps.stdout.write(`${key.name} · ${key.kind} · ${key.type} · ${chosen.environment.name}\n`)
  if (key.description) deps.stdout.write(`  ${key.description}\n`)
  for (const line of table(rows, '  ')) deps.stdout.write(`${line}\n`)
  return r.status === 'error' ? 1 : 0
}

export async function get(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['reveal'],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const name = args.positionals[0]
  if (!name) throw new UsageError('till get needs a key: till get KEY')
  const chosen = chooseEnv(
    deps,
    loadManifest(deps, args.values.get('manifest')),
    args.values.get('env'),
  )
  const key = chosen.manifest.keys.find(k => k.name === name)
  if (!key) throw new UsageError(`${name} is not a key of the manifest`, 1)
  const reveal = args.flags.has('reveal')
  if (reveal) assertRevealable(chosen, name, key)
  const result = await resolveEnvironment(
    chosen.manifest,
    chosen.environment,
    deps.providers,
    chosen.context,
    { keys: [name], describeOnly: !reveal },
  )
  const r = result.keys[0]!
  return reveal ? printReveal(deps, name, r) : printSource(deps, chosen, r)
}

type Report = (ok: boolean, text: string, hint?: string) => void

/** Runs a step. On an error, `fail` reports it and the step gives `undefined`. */
function attempt<T>(step: () => T, fail: (error: Error) => void): T | undefined {
  try {
    return step()
  } catch (error) {
    fail(error as Error)
    return undefined
  }
}

/** The manifest and the environment, or `undefined` after a report of the problem. */
function checkSetup(
  deps: Deps,
  options: { manifest: string | undefined; env: string | undefined },
  report: Report,
): { loaded: Loaded; chosen: Chosen } | undefined {
  const path = attempt(
    () => findManifest(deps.cwd, options.manifest, deps.env),
    error => report(false, 'till.yml', error.message),
  )
  if (path === undefined) return undefined
  const loaded = attempt(
    () => loadManifest(deps, path),
    error =>
      report(false, `${path}: not valid`, error.message.split('\n').slice(1).join('\n      ')),
  )
  if (!loaded) return undefined
  report(true, `${path}: valid, ${plural(loaded.manifest.keys.length, 'key')}`)
  const chosen = attempt(
    () => chooseEnv(deps, loaded, options.env),
    error => report(false, 'environment', error.message),
  )
  if (!chosen) return undefined
  report(true, header(chosen).replace(/^till [^ ]+ · /, ''))
  return { loaded, chosen }
}

/** The stores that the keys of the environment use. */
function schemesOf(loaded: Loaded, environment: string): Set<Scheme> {
  const schemes = new Set<Scheme>()
  for (const key of loaded.manifest.keys) {
    const source = sourceOf(key, environment)
    if (source.type === 'reference') schemes.add(source.reference.scheme)
  }
  return schemes
}

/**
 * The id of the check of a store, or `undefined` with no check. AWS Secrets Manager and SSM share
 * one check of the credentials.
 */
const doctorId = (provider: Provider, scheme: Scheme) =>
  provider.doctor && provider.doctor.toString() + scheme.slice(0, 3)

/** Reports the checks of one store. It gives true when a check fails. */
async function checkProvider(provider: Provider, context: ProviderContext, report: Report) {
  let failed = false
  for (const check of await provider.doctor!(context)) {
    report(check.ok, check.label, check.hint)
    if (!check.ok) failed = true
  }
  return failed
}

/** Runs the check of each store. It gives true when a check fails. */
async function checkProviders(
  deps: Deps,
  setup: { loaded: Loaded; chosen: Chosen },
  report: Report,
) {
  let failed = false
  const doctors = new Set<string>()
  for (const scheme of schemesOf(setup.loaded, setup.chosen.environment.name)) {
    const provider = deps.providers[scheme]
    if (!provider) {
      report(false, STORE_NAMES[scheme], `no provider for ${scheme}://`)
      failed = true
      continue
    }
    const id = doctorId(provider, scheme)
    if (id === undefined || doctors.has(id)) continue
    doctors.add(id)
    if (await checkProvider(provider, setup.chosen.context, report)) failed = true
  }
  return failed
}

/** Reports each generated file. It gives true when a file is not current. */
function checkGenerated(loaded: Loaded, report: Report): boolean {
  let failed = false
  for (const [lang, file] of Object.entries(loaded.manifest.gen) as [Language, string][]) {
    const current = isCurrent(loaded, lang, file)
    report(current, `${file} is ${current ? 'current' : 'not current'}`, 'Run `till gen`')
    if (!current) failed = true
  }
  return failed
}

export async function doctor(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: [],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const s = style(deps.stdout, deps.env)
  const report: Report = (ok, text, hint) => {
    deps.stdout.write(`  ${ok ? s.ok : s.bad} ${text}\n`)
    if (!ok && hint) deps.stdout.write(`      ${hint}\n`)
  }
  deps.stdout.write(`till ${VERSION} · doctor\n`)
  const major = Number(process.versions.node.split('.')[0])
  report(
    major >= 22,
    `Node ${process.versions.node}`,
    'Till needs Node 22.12 or later, or the standalone binary',
  )
  const setup = checkSetup(
    deps,
    { manifest: args.values.get('manifest'), env: args.values.get('env') },
    report,
  )
  if (!setup) return 1
  const providersFailed = await checkProviders(deps, setup, report)
  const generatedFailed = checkGenerated(setup.loaded, report)
  return providersFailed || generatedFailed ? 1 : 0
}
