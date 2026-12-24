// The store provider contract of SPEC section 8. A provider reads; it never writes.
import type { Reference, Scheme } from './references.js'

export type StoreErrorCode =
  'not_found' | 'access_denied' | 'unauthenticated' | 'locked' | 'unavailable' | 'invalid'

/** A store error. The message names the reference or the store, never a value. */
export interface StoreError {
  code: StoreErrorCode
  message: string
}

export type Resolution =
  { ok: true; value: string; version: string } | { ok: false; error: StoreError }

export type Description = { ok: true; version: string } | { ok: false; error: StoreError }

/** The settings of the environment that a provider can use (from `till.yml`). */
export interface ProviderContext {
  environment: string
  aws?: { region?: string; profile?: string }
  op?: { account?: string }
  vault?: { address?: string; namespace?: string }
  /** The env vars of the process, for credentials such as VAULT_TOKEN. */
  env: Record<string, string | undefined>
  signal?: AbortSignal
}

export interface DoctorCheck {
  ok: boolean
  /** One line: what was checked. */
  label: string
  /** What to do, if the check failed. */
  hint?: string
}

/**
 * A store provider. `resolve` and `describe` take all references of one environment for the
 * store, so a provider can batch them. Each map has an entry for each `reference.raw`.
 *
 * A provider MUST NOT write to a store: the interface has no method to write, and a test checks
 * that no provider adds one.
 */
export interface Provider {
  readonly scheme: Scheme
  /** The store name, for messages. */
  readonly name: string
  resolve(references: Reference[], context: ProviderContext): Promise<Map<string, Resolution>>
  describe(references: Reference[], context: ProviderContext): Promise<Map<string, Description>>
  /** Optional: checks for `till doctor` (the CLI is there, credentials are there). */
  doctor?(context: ProviderContext): Promise<DoctorCheck[]>
}

/** A store error with no value in it. */
export function storeError(code: StoreErrorCode, message: string): StoreError {
  return { code, message }
}

/** The same error for each reference: for a failure of the whole store. */
export function failAll<T extends Resolution | Description>(
  references: Reference[],
  error: StoreError,
): Map<string, T> {
  return new Map(references.map(r => [r.raw, { ok: false, error } as T]))
}

/** The object of a JSON text, or `undefined` for each other text. */
function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    const isObject = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    return isObject ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * Reads one field of a JSON object, for `aws-sm://...#key` and the like. The error never holds
 * the secret.
 */
export function jsonField(text: string, key: string, where: string): Resolution {
  const parsed = parseObject(text)
  if (!parsed)
    return {
      ok: false,
      error: storeError('invalid', `${where} is not a JSON object, so #${key} cannot be read`),
    }
  if (!Object.hasOwn(parsed, key))
    return { ok: false, error: storeError('not_found', `${where} has no field "${key}"`) }
  const value = parsed[key]
  return {
    ok: true,
    value: typeof value === 'string' ? value : JSON.stringify(value),
    version: '',
  }
}

/** Runs `fn` on each item, at most `limit` at a time, and keeps the order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      out[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

/** Groups items by a key, in first-seen order. */
export function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const k = key(item)
    const group = groups.get(k)
    if (group) group.push(item)
    else groups.set(k, [item])
  }
  return groups
}
