// The browser config of SPEC section 10.
import type { KeySpec, TypedManifest } from './define.js'
import type { Json } from './types.js'

const ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

/** JSON that is safe inside a `<script>` element. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, ch => ESCAPES[ch]!)
}

/** The typed public values, in manifest order, as JSON values. Keys with no value are left out. */
export function publicConfig(
  manifest: TypedManifest,
  values: Record<string, unknown>,
): Record<string, Json> {
  const out: Record<string, Json> = {}
  for (const name of manifest.names) {
    const spec = manifest.keys[name]!
    const value = values[name]
    if (spec.kind !== 'public' || value === undefined) continue
    out[name] = spec.type.toJson(value)
  }
  return out
}

export const PUBLIC_CONFIG_ID = 'till-public'

/** The `<script type="application/json" id="till-public">` element. */
export function publicConfigTag(config: Record<string, Json>): string {
  return `<script type="application/json" id="${PUBLIC_CONFIG_ID}">${safeJson(config)}</script>`
}

// An empty or filled tag, with its attributes in any order.
const TAG = new RegExp(
  `<script\\b[^>]*\\bid=["']${PUBLIC_CONFIG_ID}["'][^>]*>[\\s\\S]*?</script>`,
  'i',
)

/**
 * Fills the `till-public` tag of an HTML page with the config (inject mode). If the page has no
 * tag, the tag goes before `</head>`, or at the start of the page.
 */
export function injectPublicHtml(html: string, config: Record<string, Json>): string {
  const tag = publicConfigTag(config)
  if (TAG.test(html)) return html.replace(TAG, () => tag)
  const head = html.search(/<\/head>/i)
  return head >= 0 ? html.slice(0, head) + tag + html.slice(head) : tag + html
}

export interface PublicRead {
  /** The typed public values. A key with no value, or with a bad value, is not here. */
  values: Record<string, unknown>
  /** The public keys whose value does not have the type of the manifest. Names only. */
  rejected: string[]
  /** The keys in the config that are not public keys of the manifest. They are ignored. */
  unknown: string[]
}

/**
 * Reads a public config (the JSON of the tag, of the virtual module or of a live update) into
 * typed values. A value that does not have the generated type stays out, so a new enum value
 * cannot reach code that does not know it yet.
 */
export function readPublicConfig(manifest: TypedManifest, config: unknown): PublicRead {
  const out: PublicRead = { values: {}, rejected: [], unknown: [] }
  const source = asRecord(config)
  for (const name of Object.keys(source))
    if (manifest.keys[name]?.kind !== 'public') out.unknown.push(name)
  for (const name of manifest.names) {
    const spec = manifest.keys[name]!
    if (spec.kind === 'public') readPublicKey([name, spec], source[name], out)
  }
  return out
}

function asRecord(config: unknown): Record<string, unknown> {
  return config && typeof config === 'object' && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : {}
}

/** The typed value of a public key. It throws when the value does not have the type. */
function coercePublic(spec: KeySpec, value: unknown): unknown {
  if (spec.type.name === 'json') return value
  return spec.type.coerce(typeof value === 'string' ? value : JSON.stringify(value))
}

function readPublicKey([name, spec]: [string, KeySpec], value: unknown, out: PublicRead): void {
  if (value === undefined || value === null) {
    if (spec.hasDefault) out.values[name] = spec.default
    return
  }
  try {
    out.values[name] = coercePublic(spec, value)
  } catch {
    out.rejected.push(name)
    if (spec.hasDefault) out.values[name] = spec.default
  }
}
