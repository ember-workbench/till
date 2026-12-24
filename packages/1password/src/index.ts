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
  StoreErrorCode,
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

/** The texts of op that Till knows. The first match wins, so the order is important. */
const OP_ERRORS: { text: RegExp; code: StoreErrorCode; message: (what: string) => string }[] = [
  { text: /locked|unlock/, code: 'locked', message: () => 'the 1Password app is locked' },
  {
    text: /not (currently )?signed in|no accounts configured|session expired|sign in|authorization prompt dismissed|authentication|unauthorized|invalid token/,
    code: 'unauthenticated',
    message: () => 'op is not signed in. Run `op signin`, or set OP_SERVICE_ACCOUNT_TOKEN',
  },
  {
    text: /isn't a vault|vault .*not found|no vault/,
    code: 'not_found',
    message: what => `${what}: the vault is not found`,
  },
  {
    text: /isn't an item|item .*not found|no item|not found/,
    code: 'not_found',
    message: what => `${what}: the item is not found`,
  },
  {
    text: /permission|forbidden|access denied|not authorized/,
    code: 'access_denied',
    message: what => `${what}: access is denied`,
  },
]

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
  // A name with one quotation mark breaks the pairs, and then the full text has the error.
  const known =
    OP_ERRORS.find(e => e.text.test(text)) ??
    OP_ERRORS.find(e => e.text.test(result.stderr.toLowerCase()))
  if (known) return storeError(known.code, known.message(what))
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

type OpRef = OpReference & { raw: string }

/** The value of the one field that matches the reference. */
function readField(item: OpItem, ref: OpRef): Resolution {
  const fields = findField(item, ref)
  const where = `field "${ref.field}" of item "${ref.item}"`
  if (fields.length === 0)
    return { ok: false, error: storeError('not_found', `${where} is not found`) }
  if (fields.length > 1)
    return {
      ok: false,
      error: storeError(
        'invalid',
        `more than one field matches ${where}: add the section to the reference`,
      ),
    }
  return {
    ok: true,
    value: fields[0]!.value ?? '',
    version: `${item.id ?? ref.item}@${item.version ?? 0}`,
  }
}

const accountArgs = (context: ProviderContext) =>
  context.op?.account ? ['--account', context.op.account] : []

function signInCheck(code: number, context: ProviderContext): DoctorCheck {
  if (code !== 0)
    return {
      ok: false,
      label: 'op: not signed in',
      hint: 'Run `op signin` (or turn on the app integration), or set OP_SERVICE_ACCOUNT_TOKEN in CI',
    }
  const service = context.env.OP_SERVICE_ACCOUNT_TOKEN
  return { ok: true, label: service ? 'op: signed in with a service account' : 'op: signed in' }
}

export function onePassword(options: OnePasswordOptions = {}): Provider {
  const run = options.run ?? defaultRunner(options.bin ?? 'op')
  const concurrency = options.concurrency ?? 4

  async function getItems(
    references: Reference[],
    context: ProviderContext,
  ): Promise<Map<string, { item: OpItem } | { error: StoreError }>> {
    const groups = groupBy(references as OpRef[], r => JSON.stringify([r.vault, r.item]))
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
    for (const reference of references as OpRef[]) {
      const got = items.get(JSON.stringify([reference.vault, reference.item]))!
      out.set(
        reference.raw,
        'error' in got ? { ok: false, error: got.error } : readField(got.item, reference),
      )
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
      const whoami = await run(['whoami', '--format', 'json', ...accountArgs(context)], context.env)
      return [
        { ok: true, label: `1Password CLI (op ${version.stdout.trim()})` },
        signInCheck(whoami.code, context),
      ]
    },
  }
}

/** The 1Password provider with the op CLI on the PATH. */
export const provider: Provider = onePassword()
