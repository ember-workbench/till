// The typed manifest that `till gen` writes (SPEC section 9.1): `defineManifest`, and the
// functions `secret`, `server` and `publicKey`.
import type { Kind, TypeLike, TypeSpec } from './types.js'
import { toTypeSpec } from './types.js'

/** One key of a typed manifest. `T` is the typed value; it includes `undefined` if optional. */
export interface KeySpec<K extends Kind = Kind, T = unknown> {
  readonly kind: K
  readonly type: TypeSpec<unknown>
  /** The typed default, or `undefined`. */
  readonly default: T | undefined
  readonly hasDefault: boolean
  readonly optional: boolean
  readonly description?: string
  /** Not at runtime: carries `T` for the types. */
  readonly __value?: T
}

export type AnyKeySpec = KeySpec<Kind, unknown>
export type KeySpecs = Record<string, AnyKeySpec>

export interface TypedManifest<S extends KeySpecs = KeySpecs> {
  readonly keys: S
  /** The key names, in manifest order. */
  readonly names: readonly string[]
}

export interface KeyOptions {
  optional?: boolean
  description?: string
}

type ValueOf<S> = S extends KeySpec<Kind, infer T> ? T : never

/** The typed env of a manifest: one property for each key. */
export type TillEnvOf<M extends TypedManifest> = {
  readonly [K in keyof M['keys']]: ValueOf<M['keys'][K]>
}

type PublicNames<S extends KeySpecs> = {
  [K in keyof S]: S[K] extends KeySpec<'public', unknown> ? K : never
}[keyof S]

/**
 * The browser view of a manifest: only the `public` keys. A `secret` or `server` key is not
 * on this type, so browser code that reads one does not compile.
 */
export type TillPublicOf<M extends TypedManifest> = {
  readonly [K in PublicNames<M['keys']>]: ValueOf<M['keys'][K]>
}

function key<K extends Kind>(
  kind: K,
  type: TypeLike<unknown>,
  [def, options]: [unknown, KeyOptions | undefined],
): KeySpec<K, never> {
  const spec = toTypeSpec(type)
  // An enum default is the raw value: the type turns it into the instance.
  const value = typeof def === 'string' && spec.name !== 'string' ? spec.coerce(def) : def
  return {
    kind,
    type: spec,
    default: value as never,
    hasDefault: def !== undefined,
    optional: options?.optional ?? false,
    ...(options?.description === undefined ? {} : { description: options.description }),
  }
}

type Value<T, O> = O extends { optional: true } ? T | undefined : T

/** A `secret` key. A secret has no default (SPEC E031). */
export function secret<T, const O extends KeyOptions | undefined = undefined>(
  type: TypeLike<T>,
  def?: undefined,
  options?: O,
): KeySpec<'secret', Value<T, O>> {
  return key('secret', type, [def, options])
}

/** A `server` key: server processes only, but not a secret. */
export function server<T, const O extends KeyOptions | undefined = undefined>(
  type: TypeLike<T>,
  def?: T | string,
  options?: O,
): KeySpec<'server', Value<T, O>> {
  return key('server', type, [def, options])
}

/** A `public` key: it can go to the browser. */
export function publicKey<T, const O extends KeyOptions | undefined = undefined>(
  type: TypeLike<T>,
  def?: T | string,
  options?: O,
): KeySpec<'public', Value<T, O>> {
  return key('public', type, [def, options])
}

export function defineManifest<const S extends KeySpecs>(keys: S): TypedManifest<S> {
  return { keys, names: Object.keys(keys) }
}

/** The names of the keys of one kind, in manifest order. */
export function namesOfKind(manifest: TypedManifest, kind: Kind): string[] {
  return manifest.names.filter(name => manifest.keys[name]!.kind === kind)
}
