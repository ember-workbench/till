// HashiCorp Vault and OpenBao, KV version 2: `vault://<mount>/<path>#<key>`. The address and
// the token come from the environment settings in till.yml or from VAULT_ADDR and VAULT_TOKEN
// (BAO_ADDR and BAO_TOKEN for OpenBao), or from ~/.vault-token. One read for each path.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type {
  Description,
  DoctorCheck,
  Provider,
  ProviderContext,
  Reference,
  Resolution,
  StoreError,
  VaultReference,
} from '@till-ts/core'
import { groupBy, mapLimit, storeError } from '@till-ts/core'

export interface VaultOptions {
  fetch?: typeof fetch
  /** Reads the token file. A test gives a fake. */
  readTokenFile?: () => Promise<string | undefined>
  concurrency?: number
}

type Ref = VaultReference & { raw: string }

async function defaultTokenFile(): Promise<string | undefined> {
  try {
    return (await readFile(join(homedir(), '.vault-token'), 'utf8')).trim()
  } catch {
    return undefined
  }
}

/** The store error for an HTTP status of Vault. */
export function vaultError(status: number, what: string): StoreError {
  if (status === 404) return storeError('not_found', `${what} is not found`)
  if (status === 403)
    return storeError('access_denied', `permission denied on ${what}, or the token is not valid`)
  if (status === 401)
    return storeError('unauthenticated', 'the Vault token is not valid. Run `vault login`')
  if (status === 503) return storeError('unavailable', 'Vault is sealed or in standby')
  return storeError('unavailable', `Vault answered ${status} for ${what}`)
}

/** The address for a message, with no user and no password. */
const shown = (address: string) => address.replace(/\/\/.*@/, '//***@')

/** The check of a token that Vault did not accept, or that Vault could not check. */
function tokenProblem(self: { status: number } | { error: StoreError }): DoctorCheck {
  const error = 'error' in self ? self.error : vaultError(self.status, 'the token')
  return error.code === 'unavailable'
    ? { ok: false, label: 'Vault token: not checked', hint: error.message }
    : { ok: false, label: 'Vault token: not valid', hint: 'Run `vault login`' }
}

interface Connection {
  address: string | undefined
  token: string | undefined
  namespace: string | undefined
}

export function vault(options: VaultOptions = {}): Provider {
  const http = options.fetch ?? fetch
  const readTokenFile = options.readTokenFile ?? defaultTokenFile
  const concurrency = options.concurrency ?? 8

  async function connection(context: ProviderContext): Promise<Connection> {
    const address = context.vault?.address ?? context.env.VAULT_ADDR ?? context.env.BAO_ADDR
    const token = context.env.VAULT_TOKEN ?? context.env.BAO_TOKEN ?? (await readTokenFile())
    const namespace =
      context.vault?.namespace ?? context.env.VAULT_NAMESPACE ?? context.env.BAO_NAMESPACE
    return { address: address?.replace(/\/+$/, ''), token, namespace }
  }

  async function get(
    { address, token, namespace }: Connection,
    path: string,
    signal?: AbortSignal,
  ): Promise<
    { ok: true; body: unknown } | { ok: false; status: number } | { ok: false; error: StoreError }
  > {
    if (!address)
      return {
        ok: false,
        error: storeError(
          'unavailable',
          'no Vault address: set VAULT_ADDR, or vault.address in till.yml',
        ),
      }
    if (!token)
      return {
        ok: false,
        error: storeError(
          'unauthenticated',
          'no Vault token: run `vault login`, or set VAULT_TOKEN',
        ),
      }
    const headers: Record<string, string> = { 'X-Vault-Token': token }
    if (namespace) headers['X-Vault-Namespace'] = namespace
    try {
      const response = await http(`${address}/v1/${path}`, {
        headers,
        ...(signal ? { signal } : {}),
      })
      if (!response.ok) return { ok: false, status: response.status }
      return { ok: true, body: await response.json() }
    } catch (error) {
      const name = (error as { name?: string })?.name ?? 'Error'
      return {
        ok: false,
        error: storeError('unavailable', `Vault at ${shown(address)} cannot be reached (${name})`),
      }
    }
  }

  const encode = (path: string) => path.split('/').map(encodeURIComponent).join('/')

  async function resolve(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Resolution>()
    const groups = groupBy(references as Ref[], r => `${r.mount}/${r.path}`)
    const vault = await connection(context)
    await mapLimit([...groups.entries()], concurrency, async ([location, refs]) => {
      const { mount, path } = refs[0]!
      const got = await get(vault, `${encode(mount)}/data/${encode(path)}`, context.signal)
      for (const ref of refs) {
        if (!got.ok) {
          out.set(ref.raw, {
            ok: false,
            error: 'error' in got ? got.error : vaultError(got.status, `"${location}"`),
          })
          continue
        }
        const data = (
          got.body as { data?: { data?: Record<string, unknown>; metadata?: { version?: number } } }
        ).data
        const values = data?.data ?? {}
        if (!Object.hasOwn(values, ref.key)) {
          out.set(ref.raw, {
            ok: false,
            error: storeError('not_found', `"${location}" has no key "${ref.key}"`),
          })
          continue
        }
        const value = values[ref.key]
        out.set(ref.raw, {
          ok: true,
          value: typeof value === 'string' ? value : JSON.stringify(value),
          version: String(data?.metadata?.version ?? ''),
        })
      }
    })
    return out
  }

  async function describe(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Description>()
    const groups = groupBy(references as Ref[], r => `${r.mount}/${r.path}`)
    const vault = await connection(context)
    await mapLimit([...groups.entries()], concurrency, async ([location, refs]) => {
      const { mount, path } = refs[0]!
      const got = await get(vault, `${encode(mount)}/metadata/${encode(path)}`, context.signal)
      for (const ref of refs) {
        if (!got.ok)
          out.set(ref.raw, {
            ok: false,
            error: 'error' in got ? got.error : vaultError(got.status, `"${location}"`),
          })
        else {
          const version = (got.body as { data?: { current_version?: number } }).data
            ?.current_version
          out.set(ref.raw, { ok: true, version: String(version ?? '') })
        }
      }
    })
    return out
  }

  return {
    scheme: 'vault',
    name: 'Vault',
    resolve,
    describe,
    async doctor(context): Promise<DoctorCheck[]> {
      const vault = await connection(context)
      const { address, token } = vault
      const checks: DoctorCheck[] = [
        address
          ? { ok: true, label: `Vault address: ${shown(address)}` }
          : {
              ok: false,
              label: 'Vault address: not set',
              hint: 'Set VAULT_ADDR, or vault.address in till.yml',
            },
        token
          ? { ok: true, label: 'Vault token: found' }
          : {
              ok: false,
              label: 'Vault token: not found',
              hint: 'Run `vault login`, or set VAULT_TOKEN',
            },
      ]
      if (address && token) {
        const self = await get(vault, 'auth/token/lookup-self', context.signal)
        checks.push(self.ok ? { ok: true, label: 'Vault token: valid' } : tokenProblem(self))
      }
      return checks
    },
  }
}

export const provider: Provider = vault()
