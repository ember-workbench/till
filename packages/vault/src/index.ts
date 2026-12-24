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

/** The address for a message, with no user and no password. The address can have no scheme. */
const shown = (address: string) => address.replace(/^([a-z][a-z0-9+.-]*:[\\/]+)?.*@/is, '$1***@')

interface Connection {
  address: string | undefined
  token: string | undefined
  namespace: string | undefined
}

type Got = { body: unknown } | { error: StoreError }

/** The data of a KV version 2 answer. */
interface Data {
  data?: { data?: Record<string, unknown>; metadata?: { version?: number } }
}

/** The error of a setting that is not there, before a request. */
function notReady({ address, token }: Connection): StoreError | undefined {
  if (!address)
    return storeError(
      'unavailable',
      'no Vault address: set VAULT_ADDR, or vault.address in till.yml',
    )
  if (!token)
    return storeError('unauthenticated', 'no Vault token: run `vault login`, or set VAULT_TOKEN')
  return undefined
}

function headersOf({ token, namespace }: Connection): Record<string, string> {
  return {
    'X-Vault-Token': token!,
    ...(namespace ? { 'X-Vault-Namespace': namespace } : {}),
  }
}

/** The value of one key of a path. A value that is not a string is given as JSON. */
function keyOf(ref: Ref, body: unknown): Resolution {
  const data = (body as Data).data
  const values = data?.data ?? {}
  if (!Object.hasOwn(values, ref.key))
    return {
      ok: false,
      error: storeError('not_found', `"${ref.mount}/${ref.path}" has no key "${ref.key}"`),
    }
  const value = values[ref.key]
  return {
    ok: true,
    value: typeof value === 'string' ? value : JSON.stringify(value),
    version: String(data?.metadata?.version ?? ''),
  }
}

function currentVersion(body: unknown): Description {
  const version = (body as { data?: { current_version?: number } }).data?.current_version
  return { ok: true, version: String(version ?? '') }
}

const addressCheck = (address: string | undefined): DoctorCheck =>
  address
    ? { ok: true, label: `Vault address: ${shown(address)}` }
    : {
        ok: false,
        label: 'Vault address: not set',
        hint: 'Set VAULT_ADDR, or vault.address in till.yml',
      }

const tokenCheck = (token: string | undefined): DoctorCheck =>
  token
    ? { ok: true, label: 'Vault token: found' }
    : {
        ok: false,
        label: 'Vault token: not found',
        hint: 'Run `vault login`, or set VAULT_TOKEN',
      }

/** The check of the answer for the token: Vault accepts it, refuses it, or cannot answer. */
function acceptedCheck(self: Got): DoctorCheck {
  if (!('error' in self)) return { ok: true, label: 'Vault token: valid' }
  return self.error.code === 'unavailable'
    ? { ok: false, label: 'Vault token: not checked', hint: self.error.message }
    : { ok: false, label: 'Vault token: not valid', hint: 'Run `vault login`' }
}

const encode = (path: string) => path.split('/').map(encodeURIComponent).join('/')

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

  /** Reads one path. `what` names it in an error. */
  async function get(
    link: Connection,
    { path, what }: { path: string; what: string },
    signal?: AbortSignal,
  ): Promise<Got> {
    const problem = notReady(link)
    if (problem) return { error: problem }
    try {
      const response = await http(`${link.address}/v1/${path}`, {
        headers: headersOf(link),
        ...(signal ? { signal } : {}),
      })
      if (!response.ok) return { error: vaultError(response.status, what) }
      return { body: await response.json() }
    } catch (error) {
      const name = (error as { name?: string })?.name ?? 'Error'
      const message = `Vault at ${shown(link.address!)} cannot be reached (${name})`
      return { error: storeError('unavailable', message) }
    }
  }

  /** Reads each path one time, in one area of KV version 2, and reads each reference from it. */
  async function readPaths<T>(
    [references, context]: [Reference[], ProviderContext],
    area: 'data' | 'metadata',
    read: (ref: Ref, body: unknown) => T,
  ) {
    const out = new Map<string, T | { ok: false; error: StoreError }>()
    const groups = groupBy(references as Ref[], r => `${r.mount}/${r.path}`)
    const link = await connection(context)
    await mapLimit([...groups.entries()], concurrency, async ([location, refs]) => {
      const { mount, path } = refs[0]!
      const place = { path: `${encode(mount)}/${area}/${encode(path)}`, what: `"${location}"` }
      const got = await get(link, place, context.signal)
      for (const ref of refs)
        out.set(ref.raw, 'error' in got ? { ok: false, error: got.error } : read(ref, got.body))
    })
    return out
  }

  return {
    scheme: 'vault',
    name: 'Vault',
    resolve: (references, context) => readPaths([references, context], 'data', keyOf),
    describe: (references, context) =>
      readPaths([references, context], 'metadata', (_ref, body) => currentVersion(body)),
    async doctor(context): Promise<DoctorCheck[]> {
      const link = await connection(context)
      const checks = [addressCheck(link.address), tokenCheck(link.token)]
      if (link.address && link.token) {
        const place = { path: 'auth/token/lookup-self', what: 'the token' }
        checks.push(acceptedCheck(await get(link, place, context.signal)))
      }
      return checks
    },
  }
}

export const provider: Provider = vault()
