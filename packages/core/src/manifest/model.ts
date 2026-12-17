// The model of a parsed `till.yml` (SPEC sections 2 to 5, 7, 11 to 13): types and constants.
import type { Reference } from '../references.js'
import type { Kind, TypeName } from '../types.js'

export interface EnvironmentModel {
  name: string
  local: boolean
  aws?: { region?: string; profile?: string }
  op?: { account?: string }
  vault?: { address?: string; namespace?: string }
}

export type ValueModel =
  { type: 'reference'; reference: Reference } | { type: 'literal'; value: string }

export interface KeyModel {
  name: string
  kind: Kind
  type: TypeName
  values?: string[]
  /** The raw default, as a literal. */
  default?: string
  optional: boolean
  description?: string
  /** The value in each environment that sets one. */
  values_by_env: Record<string, ValueModel>
}

export const TARGET_TYPES = [
  'vercel',
  'netlify',
  'heroku',
  'render',
  'fly',
  'github',
  'cloudflare',
] as const
export type TargetType = (typeof TARGET_TYPES)[number]

export interface TargetModel {
  name: string
  type: TargetType
  /** A reference, or `env:NAME`. */
  token: string
  /** Manifest environment to the target's environment, app, service or script. */
  environments: Record<string, string>
  kinds: Kind[]
  /** The other fields of the target (project, team, site, account, repo, script). */
  options: Record<string, string>
}

export const PUBLISHERS = ['dovetail-server', 'rails', 'supabase', 'neon'] as const
export type Publisher = (typeof PUBLISHERS)[number]
export const LIVE_EVENTS = ['aws-eventbridge', 'gcp-pubsub', 'azure-event-grid'] as const

export interface LiveModel {
  publish: Publisher
  url: string
  token?: string
  /** The poll interval in milliseconds. */
  interval: number
  events?: (typeof LIVE_EVENTS)[number]
  syncOnChange: string[]
}

export interface GenModel {
  ts?: string
  ruby?: string
  python?: string
}

export interface ManifestModel {
  version: 1
  environments: EnvironmentModel[]
  keys: KeyModel[]
  targets: TargetModel[]
  live?: LiveModel
  gen: GenModel
}

export interface ManifestError {
  code: string
  /** Where the error is, for example `keys.STRIPE_SECRET_KEY.production`. */
  path: string
  message: string
}

export type ParseResult =
  | { ok: true; manifest: ManifestModel; errors: [] }
  | { ok: false; manifest?: undefined; errors: ManifestError[] }
