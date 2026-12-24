// Parses and checks `till.yml` (SPEC sections 2 to 5, 7, 11 to 13). Only the TypeScript core
// reads the manifest. This entry point needs the `yaml` package; the main entry does not, so
// edge code can import it.
import type { KeySpec, TypedManifest } from '../define.js'
import { defineManifest } from '../define.js'
import type { Reference } from '../references.js'
import { typeFor } from '../types.js'
import type { EnvironmentModel, KeyModel, ManifestModel } from './model.js'
import { parseManifest } from './parse.js'

export type {
  EnvironmentModel,
  GenModel,
  KeyModel,
  LiveModel,
  ManifestError,
  ManifestModel,
  ParseResult,
  Publisher,
  TargetModel,
  TargetType,
  ValueModel,
} from './model.js'
export { LIVE_EVENTS, PUBLISHERS, TARGET_TYPES } from './model.js'
export { parseInterval, parseManifest } from './parse.js'

/** The error codes of a manifest, sorted and unique (the form of the vectors). */
export function errorCodes(text: string): string[] {
  return [...new Set(parseManifest(text).errors.map(e => e.code))].sort()
}

export type SourceModel =
  | { type: 'reference'; reference: Reference }
  | { type: 'literal'; value: string }
  | { type: 'default'; value: string }
  | { type: 'none' }

/** Where the value of a key in an environment comes from (SPEC section 4). */
export function sourceOf(key: KeyModel, environment: string): SourceModel {
  const values = key.values_by_env
  const value = Object.hasOwn(values, environment) ? values[environment] : undefined
  if (value) return value
  if (key.default !== undefined) return { type: 'default', value: key.default }
  return { type: 'none' }
}

export function findEnvironment(
  manifest: ManifestModel,
  name: string,
): EnvironmentModel | undefined {
  return manifest.environments.find(e => e.name === name)
}

/**
 * The environment to use (SPEC section 3.1): the option, then `TILL_ENV`, then the first local
 * environment.
 */
export function chooseEnvironment(
  manifest: ManifestModel,
  option: string | undefined,
  envVar: string | undefined,
):
  | { ok: true; environment: EnvironmentModel; how: 'option' | 'TILL_ENV' | 'default' }
  | { ok: false; error: string } {
  const pick = option ?? envVar
  if (pick !== undefined && pick !== '') {
    const found = findEnvironment(manifest, pick)
    if (!found)
      return {
        ok: false,
        error: `unknown environment "${pick}". The environments are: ${manifest.environments.map(e => e.name).join(', ')}`,
      }
    return { ok: true, environment: found, how: option !== undefined ? 'option' : 'TILL_ENV' }
  }
  const local = manifest.environments.find(e => e.local)
  if (local) return { ok: true, environment: local, how: 'default' }
  return {
    ok: false,
    error: 'no environment: use -e <name> or set TILL_ENV. No environment is local.',
  }
}

/** The typed manifest of a parsed `till.yml`, for the runtime functions of the core. */
export function typedManifest(manifest: ManifestModel): TypedManifest {
  const specs: Record<string, KeySpec> = {}
  for (const key of manifest.keys) {
    const type = typeFor(key.type, key.values)
    specs[key.name] = {
      kind: key.kind,
      type,
      default: key.default === undefined ? undefined : type.coerce(key.default),
      hasDefault: key.default !== undefined,
      optional: key.optional,
      ...(key.description === undefined ? {} : { description: key.description }),
    }
  }
  return defineManifest(specs)
}

export type {
  KeyResult,
  KeyStatus,
  Providers,
  ResolveOptions,
  ResolveResult,
  StoreUse,
} from './resolve.js'
export { contextFor, resolveEnvironment, shortHash } from './resolve.js'
export type { Language } from './gen.js'
export { GENERATORS, generatePython, generateRuby, generateTypeScript, pascalCase } from './gen.js'
