// The types of SPEC section 6, and their coercion from a string.

export type Kind = 'secret' | 'server' | 'public'
export const KINDS: readonly Kind[] = ['secret', 'server', 'public']

export type TypeName = 'string' | 'int' | 'number' | 'bool' | 'url' | 'json' | 'enum'
export const TYPE_NAMES: readonly TypeName[] = [
  'string',
  'int',
  'number',
  'bool',
  'url',
  'json',
  'enum',
]

/** A JSON value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** A coercion failure. The message is one of the fixed messages of the spec: no value in it. */
export class CoercionError extends Error {
  override name = 'CoercionError'
}

/** A type of a key: its name, and how to turn the string from a store into the typed value. */
export interface TypeSpec<T> {
  readonly name: TypeName
  /** The values of an `enum`, in manifest order. */
  readonly values?: readonly string[]
  /** The typed value, or a {@link CoercionError}. */
  coerce(raw: string): T
  /** The value as JSON, for the browser config and live updates. */
  toJson(value: T): Json
}

const INT = /^[+-]?[0-9]+$/
const NUMBER = /^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$/
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/
const TRUE = new Set(['true', '1', 'yes', 'on'])
const FALSE = new Set(['false', '0', 'no', 'off'])

// White space as the spec reads it: the JS trim set, which also matches Ruby's strip and
// Python's strip for the ASCII cases in the vectors.
const trim = (raw: string) => raw.trim()

export const MESSAGES = {
  int: 'the value is not an integer',
  number: 'the value is not a number',
  bool: 'the value is not a boolean (true, false, 1, 0, yes, no, on, off)',
  url: 'the value is not an absolute URL',
  json: 'the value is not valid JSON',
  enum: (values: readonly string[]) => `the value is not one of: ${values.join(', ')}`,
} as const

export const string: TypeSpec<string> = {
  name: 'string',
  coerce: raw => raw,
  toJson: value => value,
}

export const int: TypeSpec<number> = {
  name: 'int',
  coerce(raw) {
    const text = trim(raw)
    if (!INT.test(text)) throw new CoercionError(MESSAGES.int)
    const value = Number(text)
    if (!Number.isSafeInteger(value)) throw new CoercionError(MESSAGES.int)
    return value
  },
  toJson: value => value,
}

export const number: TypeSpec<number> = {
  name: 'number',
  coerce(raw) {
    const text = trim(raw)
    if (!NUMBER.test(text)) throw new CoercionError(MESSAGES.number)
    const value = Number(text)
    if (!Number.isFinite(value)) throw new CoercionError(MESSAGES.number)
    return value
  },
  toJson: value => value,
}

export const bool: TypeSpec<boolean> = {
  name: 'bool',
  coerce(raw) {
    const text = trim(raw).toLowerCase()
    if (TRUE.has(text)) return true
    if (FALSE.has(text)) return false
    throw new CoercionError(MESSAGES.bool)
  },
  toJson: value => value,
}

export const url: TypeSpec<string> = {
  name: 'url',
  coerce(raw) {
    const text = trim(raw)
    if (!URL_SCHEME.test(text)) throw new CoercionError(MESSAGES.url)
    return text
  },
  toJson: value => value,
}

export const json: TypeSpec<Json> = {
  name: 'json',
  coerce(raw) {
    try {
      return JSON.parse(raw) as Json
    } catch {
      throw new CoercionError(MESSAGES.json)
    }
  },
  toJson: value => value,
}

/** An `enum` of strings, as the manifest gives it. */
export function oneOf<const V extends string>(values: readonly V[]): TypeSpec<V> {
  return {
    name: 'enum',
    values,
    coerce(raw) {
      const text = trim(raw)
      if ((values as readonly string[]).includes(text)) return text as V
      throw new CoercionError(MESSAGES.enum(values))
    },
    toJson: value => value,
  }
}

/**
 * A Real Enums class (`@real-enums/core`), as `till gen` writes it. Structural, so the core
 * needs no dependency on Real Enums.
 */
export interface EnumClass<T> {
  prototype: T
  valueFor(raw: string): unknown
  readonly values: readonly unknown[]
}

const isEnumClass = (value: unknown): value is EnumClass<unknown> =>
  typeof value === 'function' && typeof (value as { valueFor?: unknown }).valueFor === 'function'

/** An `enum` whose typed value is an instance of a Real Enums class. */
export function enumOf<T>(cls: EnumClass<T>): TypeSpec<T> {
  const values = cls.values.map(v => String((v as { value?: string }).value ?? v))
  return {
    name: 'enum',
    values,
    coerce(raw) {
      const text = trim(raw)
      const found = values.includes(text) ? cls.valueFor(text) : undefined
      if (found === undefined) throw new CoercionError(MESSAGES.enum(values))
      return found as T
    },
    toJson: value => String((value as { value?: string }).value ?? value),
  }
}

/** A type, or a Real Enums class, as the functions of `defineManifest` accept it. */
export type TypeLike<T> = TypeSpec<T> | EnumClass<T>

export function toTypeSpec<T>(type: TypeLike<T>): TypeSpec<T> {
  return isEnumClass(type) ? enumOf(type as EnumClass<T>) : (type as TypeSpec<T>)
}

const PLAIN_TYPES = new Map<TypeName, TypeSpec<unknown>>(
  [string, int, number, bool, url, json].map(type => [type.name, type as TypeSpec<unknown>]),
)

/** The type spec for a type name of the manifest. */
export function typeFor(name: TypeName, values?: readonly string[]): TypeSpec<unknown> {
  return name === 'enum' ? oneOf(values ?? []) : PLAIN_TYPES.get(name)!
}
