// `till sync TARGET [-e ENV] [--plan] [--prune]`: write the values of the manifest to a deploy
// target (Vercel, Netlify, Heroku, Render, Fly, GitHub Actions, Cloudflare). It compares
// versions, never values, and prints no value.
import type { ResolveResult, TargetModel } from '@till-ts/core/manifest'
import { resolveEnvironment } from '@till-ts/core/manifest'

import type { Chosen, Deps, Style } from '../context.js'
import {
  UsageError,
  chooseEnv,
  loadManifest,
  parseArgs,
  plural,
  readToken,
  style,
  table,
} from '../context.js'
import type { SyncPlan } from '../sync/plan.js'
import { planIsEmpty, planSync } from '../sync/plan.js'
import type { DesiredValue, TargetAdapter } from '../sync/targets.js'
import { adapterFor } from '../sync/targets.js'

/** The libsodium sealed box that GitHub needs for a secret. */
export async function seal(value: string, publicKey: string): Promise<string> {
  const { default: sodium } = await import('libsodium-wrappers')
  await sodium.ready
  const box = sodium.crypto_box_seal(
    sodium.from_string(value),
    sodium.from_base64(publicKey, sodium.base64_variants.ORIGINAL),
  )
  return sodium.to_base64(box, sodium.base64_variants.ORIGINAL)
}

type Out = (line: string) => void

/** Where the lines of a sync go, and the marks that they use. */
interface Printer {
  out: Out
  s: Style
}

/** The target of the manifest, and its place for the environment. */
function findTarget(chosen: Chosen, targetName: string): { target: TargetModel; where: string } {
  const target = chosen.manifest.targets.find(t => t.name === targetName)
  if (!target) throw new UsageError(`${targetName} is not a target of the manifest`, 1)
  const where = target.environments[chosen.environment.name]
  if (!where) throw new UsageError(`${targetName} has no mapping for ${chosen.environment.name}`, 1)
  return { target, where }
}

/** The lines for each key that does not pass. */
function problemLines(result: ResolveResult, s: Style): string[] {
  return result.keys
    .filter(k => k.status !== 'ok' && k.status !== 'none')
    .map(r => `  ${s.bad} ${r.key.name}  ${r.error?.message ?? r.invalid ?? 'no value'}`)
}

/** Resolves the keys of the kinds that the target takes. */
function resolveTarget(deps: Deps, chosen: Chosen, target: TargetModel): Promise<ResolveResult> {
  const keys = chosen.manifest.keys.filter(k => target.kinds.includes(k.kind)).map(k => k.name)
  return resolveEnvironment(chosen.manifest, chosen.environment, deps.providers, chosen.context, {
    keys,
  })
}

function desiredOf(result: ResolveResult): DesiredValue[] {
  return result.keys
    .filter(r => r.raw !== undefined)
    .map(r => ({ key: r.key.name, kind: r.key.kind, value: r.raw!, version: r.version ?? '' }))
}

function planRows(plan: SyncPlan): string[][] {
  return [
    ...plan.add.map(d => ['+', d.key, d.kind, 'new']),
    ...plan.change.map(d => ['~', d.key, d.kind, d.from === '?' ? 'write' : 'version changed']),
    ...plan.remove.map(key => ['-', key, '', 'not in the manifest']),
    ...plan.same.map(d => ['=', d.key, d.kind, '']),
  ]
}

function countsOf(plan: SyncPlan): string {
  return [
    `${plan.add.length + plan.change.length} to write`,
    ...(plan.remove.length ? [`${plan.remove.length} to remove`] : []),
    `${plan.same.length} the same`,
  ].join(', ')
}

/** Prints the plan. It gives true when the plan has a change to write. */
function printPlan(plan: SyncPlan, name: string, { out, s }: Printer): boolean {
  for (const line of table(planRows(plan), '  ')) out(line)
  if (plan.note) out(`  ${s.warn} ${plan.note}`)
  if (!planIsEmpty(plan)) return true
  out(`${s.ok} ${name} is in sync. Nothing to write.`)
  return false
}

/** Writes the plan to the target, and says what the target does next. */
async function applyPlan(adapter: TargetAdapter, plan: SyncPlan, { out, s }: Printer) {
  await adapter.apply([...plan.add, ...plan.change], plan.remove, plan.record, plan.marker)
  const writes = plan.add.length + plan.change.length
  const record = adapter.readsRecord ? ' and the TILL_SYNC record' : ''
  out(
    `${s.ok} wrote ${plural(writes, 'key')}${record}${plan.remove.length ? `, removed ${plan.remove.length}` : ''}. No value was printed.`,
  )
}

export async function syncTarget(
  deps: Deps,
  chosen: Chosen,
  targetName: string,
  options: { plan: boolean; prune: boolean },
): Promise<boolean> {
  const { target, where } = findTarget(chosen, targetName)
  const s = style(deps.stdout, deps.env)
  const out: Out = line => deps.stdout.write(`${line}\n`)

  const result = await resolveTarget(deps, chosen, target)
  out(
    `till sync ${target.name} · ${chosen.environment.name} → ${where}${options.plan ? ' · plan only' : ''}`,
  )
  if (!result.ok) {
    for (const line of problemLines(result, s)) out(line)
    out('Nothing was written: fix the keys, then sync again.')
    return false
  }
  const token = await readToken(deps, chosen, target.token, `target ${target.name}`)
  const adapter = adapterFor({ target, where, token, fetch: deps.fetch, seal })
  const plan = await planSync(chosen.environment.name, desiredOf(result), await adapter.read(), {
    readsRecord: adapter.readsRecord,
    prune: options.prune,
  })
  if (!printPlan(plan, target.name, { out, s })) return true
  if (options.plan) out(`${countsOf(plan)}. Plan only: nothing was written.`)
  else {
    await applyPlan(adapter, plan, { out, s })
    out(AFTER[target.type])
  }
  return true
}

/** What the platform does with the new values. Till starts no deploy. */
const AFTER: Record<string, string> = {
  vercel: 'Vercel reads new values at the next deploy.',
  netlify: 'Netlify reads new values at the next deploy.',
  heroku: 'Heroku restarts the dynos of the app with the new values.',
  render: 'Render reads new values at the next deploy.',
  fly: 'Fly makes a new release of the app with the new values.',
  github: 'The next workflow run reads the new values.',
  cloudflare: 'The Worker reads the new values at its next request.',
}

export async function sync(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['plan', 'prune'],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const name = args.positionals[0]
  const loaded = loadManifest(deps, args.values.get('manifest'))
  if (!name) {
    const names = loaded.manifest.targets.map(t => t.name)
    throw new UsageError(
      `till sync needs a target: ${names.length ? names.join(', ') : 'the manifest has no targets'}`,
    )
  }
  const target = loaded.manifest.targets.find(t => t.name === name)
  if (!target) throw new UsageError(`${name} is not a target of the manifest`, 1)
  const envs = args.values.has('env') ? [args.values.get('env')!] : Object.keys(target.environments)
  let ok = true
  for (const env of envs)
    ok =
      (await syncTarget(deps, chooseEnv(deps, loaded, env), name, {
        plan: args.flags.has('plan'),
        prune: args.flags.has('prune'),
      })) && ok
  return ok ? 0 : 1
}
