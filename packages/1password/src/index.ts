// The 1Password store: op:// references, read with the 1Password CLI (`op`). One `op item get`
// reads each item, so the fields of one item cost one call. The CLI uses the desktop app
// integration on a developer's computer, and OP_SERVICE_ACCOUNT_TOKEN in CI.
import { spawn } from 'node:child_process'

import type {
  Description,
  DoctorCheck,
  OpReference,
  Provider,
  ProviderContext,
  Reference,
  Resolution,
  StoreError,
} from '@till-ts/core'
import { groupBy, mapLimit, storeError } from '@till-ts/core'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs the op CLI. A test gives a fake. */
export type OpRunner = (
  args: string[],
  env: Record<string, string | undefined>,
) => Promise<RunResult>

export interface OnePasswordOptions {
  /** The op binary. Default: `op` on the PATH. */
  bin?: string
  run?: OpRunner
  /** How many `op` processes at one time. Default 4. */
  concurrency?: number
}

interface OpField {
  id?: string
  label?: string
  value?: string
  section?: { id?: string; label?: string }
}

interface OpItem {
  id?: string
  version?: number
  fields?: OpField[]
}

function defaultRunner(bin: string): OpRunner {
  return (args, env) =>
    new Promise(resolve => {
      const child = spawn(bin, args, {
        env: env as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on('data', (d: Buffer) => out.push(d))
      child.stderr.on('data', (d: Buffer) => err.push(d))
      child.on('error', (e: NodeJS.ErrnoException) =>
        resolve({
          code: e.code === 'ENOENT' ? 127 : 1,
          stdout: '',
          stderr: e.code ?? 'spawn error',
        }),
      )
      child.on('close', code =>
        resolve({
          code: code ?? 1,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        }),
      )
    })
}

/**
 * The store error for a failed `op` call. The text of the CLI is matched but not copied, so no
 * value can get into a message.
 */
export function opError(result: RunResult, what: string): StoreError {
  // op writes the names of items and vaults in quotation marks. A name is not a text to match.
  const text = result.stderr.toLowerCase().replace(/"[^"]*"/g, '""')
  if (result.code === 127 || text.includes('enoent'))
    return storeError(
      'unavailable',
      'the 1Password CLI (op) is not installed. Install it, then run `op signin`',
    )
  if (/locked|unlock/.test(text)) return storeError('locked', 'the 1Password app is locked')
  if (
    /not (currently )?signed in|no accounts configured|session expired|sign in|authorization prompt dismissed|authentication|unauthorized|invalid token/.test(
      text,
    )
  )
    return storeError(
      'unauthenticated',
      'op is not signed in. Run `op signin`, or set OP_SERVICE_ACCOUNT_TOKEN',
    )
  if (/isn't a vault|vault .*not found|no vault/.test(text))
    return storeError('not_found', `${what}: the vault is not found`)
  if (/isn't an item|item .*not found|no item|not found/.test(text))
    return storeError('not_found', `${what}: the item is not found`)
  if (/permission|forbidden|access denied|not authorized/.test(text))
    return storeError('access_denied', `${what}: access is denied`)
  return storeError('unavailable', `op failed for ${what} (exit code ${result.code})`)
}

const lower = (s: string | undefined) => (s ?? '').toLowerCase()

/** The field of an item for a reference: by label or id, in the section if there is one. */
export function findField(item: OpItem, ref: OpReference): OpField[] {
  return (item.fields ?? []).filter(field => {
    const nameMatch = lower(field.label) === lower(ref.field) || field.id === ref.field
    if (!nameMatch) return false
    if (ref.section === null) return true
    return lower(field.section?.label) === lower(ref.section) || field.section?.id === ref.section
  })
}

const accountArgs = (context: ProviderContext) =>
  context.op?.account ? ['--account', context.op.account] : []

export function onePassword(options: OnePasswordOptions = {}): Provider {
  const run = options.run ?? defaultRunner(options.bin ?? 'op')
  const concurrency = options.concurrency ?? 4

  async function getItems(
    references: Reference[],
    context: ProviderContext,
  ): Promise<Map<string, { item: OpItem } | { error: StoreError }>> {
    const refs = references as (OpReference & { raw: string })[]
    const groups = groupBy(refs, r => JSON.stringify([r.vault, r.item]))
    const results = new Map<string, { item: OpItem } | { error: StoreError }>()
    await mapLimit([...groups.entries()], concurrency, async ([group, members]) => {
      const { vault, item } = members[0]!
      const args = ['item', 'get', item, '--vault', vault, '--format', 'json']
      const result = await run([...args, ...accountArgs(context)], context.env)
      const what = `item "${item}" in vault "${vault}"`
      if (result.code !== 0) {
        results.set(group, { error: opError(result, what) })
        return
      }
      try {
        results.set(group, { item: JSON.parse(result.stdout) as OpItem })
      } catch {
        results.set(group, {
          error: storeError('invalid', `op gave output that is not JSON for ${what}`),
        })
      }
    })
    return results
  }

  async function resolve(references: Reference[], context: ProviderContext) {
    const items = await getItems(references, context)
    const out = new Map<string, Resolution>()
    for (const reference of references as (OpReference & { raw: string })[]) {
      const got = items.get(JSON.stringify([reference.vault, reference.item]))!
      if ('error' in got) {
        out.set(reference.raw, { ok: false, error: got.error })
        continue
      }
      const fields = findField(got.item, reference)
      const where = `field "${reference.field}" of item "${reference.item}"`
      if (fields.length === 0)
        out.set(reference.raw, {
          ok: false,
          error: storeError('not_found', `${where} is not found`),
        })
      else if (fields.length > 1)
        out.set(reference.raw, {
          ok: false,
          error: storeError(
            'invalid',
            `more than one field matches ${where}: add the section to the reference`,
          ),
        })
      else
        out.set(reference.raw, {
          ok: true,
          value: fields[0]!.value ?? '',
          version: `${got.item.id ?? reference.item}@${got.item.version ?? 0}`,
        })
    }
    return out
  }

  return {
    scheme: 'op',
    name: '1Password',
    resolve,

    // 1Password has no call that gives the version without the values, so the watcher needs
    // read access to the items (ADR-0002). The values are dropped here.
    async describe(references, context) {
      const resolved = await resolve(references, context)
      const out = new Map<string, Description>()
      for (const [raw, r] of resolved) out.set(raw, r.ok ? { ok: true, version: r.version } : r)
      return out
    },

    async doctor(context): Promise<DoctorCheck[]> {
      const version = await run(['--version'], context.env)
      if (version.code !== 0)
        return [
          {
            ok: false,
            label: '1Password CLI (op)',
            hint: 'Install the 1Password CLI: https://developer.1password.com/docs/cli/get-started/',
          },
        ]
      const checks: DoctorCheck[] = [
        { ok: true, label: `1Password CLI (op ${version.stdout.trim()})` },
      ]
      const whoami = await run(['whoami', '--format', 'json', ...accountArgs(context)], context.env)
      checks.push(
        whoami.code === 0
          ? {
              ok: true,
              label: context.env.OP_SERVICE_ACCOUNT_TOKEN
                ? 'op: signed in with a service account'
                : 'op: signed in',
            }
          : {
              ok: false,
              label: 'op: not signed in',
              hint: 'Run `op signin` (or turn on the app integration), or set OP_SERVICE_ACCOUNT_TOKEN in CI',
            },
      )
      return checks
    },
  }
}

/** The 1Password provider with the op CLI on the PATH. */
export const provider: Provider = onePassword()
