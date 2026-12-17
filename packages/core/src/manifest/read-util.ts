// Helpers that the readers of `till.yml` share.
import type { ManifestError } from './model.js'

export type Raw = string | null | Raw[] | { [key: string]: Raw }
export type RawMap = { [key: string]: Raw }

export const isMap = (v: Raw | undefined): v is RawMap =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
export const isList = (v: Raw | undefined): v is Raw[] => Array.isArray(v)
export const isText = (v: Raw | undefined): v is string => typeof v === 'string'
export const isOneOf = (list: readonly string[], v: Raw | undefined): v is string =>
  isText(v) && list.includes(v)

const INTERVAL = /^([0-9]+)(ms|s|m|h)$/
const MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** `60s` and the like, in milliseconds, or `null`. */
export function parseInterval(text: string): number | null {
  const match = INTERVAL.exec(text)
  return match ? Number(match[1]) * MS[match[2]!]! : null
}

/** The errors of one parse, in the order that the checks find them. */
export class Report {
  readonly errors: ManifestError[] = []

  fail(code: string, path: string, message: string): void {
    this.errors.push({ code, path, message })
  }
}
