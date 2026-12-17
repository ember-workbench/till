// @till-ts/next: the public keys of till.yml for Next.js.
//
//   // next.config.ts, with `till run -- next build`
//   import { withTill } from '@till-ts/next'
//   import { manifest } from './src/till.gen'
//   export default withTill({ reactStrictMode: true }, { manifest })
//
// Next.js puts each NEXT_PUBLIC_* value in the browser bundle, so only public keys get these
// names. Server code reads the other keys with `load()` from @till-ts/node.
import type { EnvSource, TypedManifest } from '@till-ts/core'
import { TillMissingKeysError, namesOfKind, publicConfig, readEnv } from '@till-ts/core'

export const PREFIX = 'NEXT_PUBLIC_'
/** The env var that holds the whole public config as JSON, for `tillPublic()`. */
export const CONFIG_NAME = 'NEXT_PUBLIC_TILL_PUBLIC'

export class TillLeakError extends Error {
  override name = 'TillLeakError'
}

export interface WithTillOptions {
  /** The typed manifest that `till gen` writes. */
  manifest: TypedManifest
  /** The env vars. Default: process.env. */
  source?: EnvSource
}

interface NextConfigLike {
  env?: Record<string, string | undefined>
}

function assertNoPublicName(manifest: TypedManifest, source: EnvSource, name: string): void {
  if (source[`${PREFIX}${name}`] === undefined) return
  throw new TillLeakError(
    `${PREFIX}${name} is set, and ${name} is a ${manifest.keys[name]!.kind} key. Next.js would put it in the browser bundle. Remove ${PREFIX}${name}.`,
  )
}

function assertNoLeak(manifest: TypedManifest, source: EnvSource): void {
  const names = [...namesOfKind(manifest, 'secret'), ...namesOfKind(manifest, 'server')]
  for (const name of names) assertNoPublicName(manifest, source, name)
}

function publicOnly(manifest: TypedManifest) {
  const names = namesOfKind(manifest, 'public')
  return { keys: Object.fromEntries(names.map(n => [n, manifest.keys[n]!])), names }
}

function toNextEnv(config: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(config))
    env[`${PREFIX}${name}`] = typeof value === 'string' ? value : JSON.stringify(value)
  env[CONFIG_NAME] = JSON.stringify(config)
  return env
}

/** The NEXT_PUBLIC_* env of the public keys. Throws if a secret or server key has a public name. */
export function nextPublicEnv(
  manifest: TypedManifest,
  source: EnvSource = process.env,
): Record<string, string> {
  assertNoLeak(manifest, source)
  const { values, missing, invalid } = readEnv(publicOnly(manifest), source)
  if (missing.length > 0 || invalid.length > 0)
    throw new TillMissingKeysError(
      missing,
      invalid,
      source.TILL_ENV,
      'Run `next build` under `till run`.',
    )
  return toNextEnv(publicConfig(manifest, values))
}

function assertConfigEnv(manifest: TypedManifest, env: Record<string, unknown>): void {
  for (const name of Object.keys(env)) {
    const entry = manifest.keys[name]
    if (entry && entry.kind !== 'public')
      throw new TillLeakError(
        `next.config env has ${name}, a ${entry.kind} key. Next.js would put it in the browser bundle.`,
      )
  }
}

/** Adds the public keys to the `env` of a Next.js config. */
export function withTill<C extends NextConfigLike>(
  config: C,
  options: WithTillOptions,
): C & { env: Record<string, string | undefined> } {
  const env = nextPublicEnv(options.manifest, options.source ?? process.env)
  assertConfigEnv(options.manifest, config.env ?? {})
  return { ...config, env: { ...config.env, ...env } }
}
