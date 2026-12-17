// The env contract of SPEC section 9.4, and the reports of missing and invalid keys.
import type { KeySpec, TillEnvOf, TypedManifest } from './define.js'
import type { Kind, TypeName } from './types.js'
import { CoercionError } from './types.js'

export interface KeyProblem {
  key: string
  kind: Kind
  type: TypeName
}

export interface InvalidKey extends KeyProblem {
  error: string
}

export interface EnvReadResult {
  /** The typed value of each key with a value, and `undefined` for an optional key with none. */
  values: Record<string, unknown>
  missing: KeyProblem[]
  invalid: InvalidKey[]
}

export type EnvSource = Record<string, string | undefined>

/** Reads one key into the result: its value, or its place in `missing` or `invalid`. */
function readEnvKey(name: string, spec: KeySpec, raw: string | undefined, result: EnvReadResult) {
  const problem = { key: name, kind: spec.kind, type: spec.type.name }
  if (raw === undefined) {
    if (spec.hasDefault) result.values[name] = spec.default
    else if (spec.optional) result.values[name] = undefined
    else result.missing.push(problem)
    return
  }
  try {
    result.values[name] = spec.type.coerce(raw)
  } catch (error) {
    if (!(error instanceof CoercionError)) throw error
    result.invalid.push({ ...problem, error: error.message })
  }
}

/** Reads each key of the manifest from env vars, typed. Reports every problem, not the first. */
export function readEnv(manifest: TypedManifest, source: EnvSource): EnvReadResult {
  const result: EnvReadResult = { values: {}, missing: [], invalid: [] }
  for (const name of manifest.names) readEnvKey(name, manifest.keys[name]!, source[name], result)
  return result
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function columns(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map(r => r[i]!.length)))
  return rows.map(r =>
    r
      .map((cell, i) => cell.padEnd(widths[i]!))
      .join('  ')
      .trimEnd(),
  )
}

/** The head of one group of problems, or `null` when the group is empty. */
function headOf(count: number, state: string): string | null {
  return count > 0 ? `${plural(count, 'key')} ${count === 1 ? 'is' : 'are'} ${state}` : null
}

/** The text of a report of missing and invalid keys. It names keys, never values. */
export function formatProblems(
  missing: KeyProblem[],
  invalid: InvalidKey[],
  options: { environment?: string; where?: string } = {},
): string {
  const scope = options.where ?? (options.environment ? `for ${options.environment}` : '')
  const heads = [headOf(missing.length, 'missing'), headOf(invalid.length, 'not valid')].filter(
    h => h !== null,
  )
  const lines = [`${heads.join(', ')}${scope ? ` ${scope}` : ''}`]
  const rows = [
    ...missing.map(p => [p.key, p.kind, p.type]),
    ...invalid.map(p => [p.key, p.kind, p.type, `${p.type}: ${p.error}`]),
  ].map(r => (r.length === 3 ? [...r, ''] : r))
  if (rows.length > 0) lines.push(...columns(rows).map(line => `  ${line}`))
  return lines.join('\n')
}

/** The error of a boot check: some keys are missing or not valid. */
export class TillMissingKeysError extends Error {
  override name = 'TillMissingKeysError'
  // skillsaw-exempt CQ-PARAM: Public API. A change of the parameters breaks the callers.
  constructor(
    readonly missing: KeyProblem[],
    readonly invalid: InvalidKey[],
    readonly environment?: string,
    hint?: string,
    where?: string,
  ) {
    super(
      formatProblems(missing, invalid, {
        ...(environment === undefined ? {} : { environment }),
        ...(where === undefined ? {} : { where }),
      }) + (hint ? `\n${hint}` : ''),
    )
  }
}

/** The typed env, or a {@link TillMissingKeysError} with every problem. */
export function checkEnv<M extends TypedManifest>(
  manifest: M,
  source: EnvSource,
  options: { environment?: string; hint?: string; where?: string } = {},
): TillEnvOf<M> {
  const { values, missing, invalid } = readEnv(manifest, source)
  if (missing.length > 0 || invalid.length > 0)
    throw new TillMissingKeysError(
      missing,
      invalid,
      options.environment,
      options.hint,
      options.where,
    )
  return values as TillEnvOf<M>
}

/** The line that a host logs at boot when the check passes. */
export function bootLine(count: number, environment?: string, source?: string): string {
  const where = source ? ` ${source}` : ''
  const env = environment ? ` (${environment})` : ''
  return `Till: ${plural(count, 'key')} present${where}, types valid${env}`
}
