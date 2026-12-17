// The references and literals of SPEC section 7.

export type Scheme = 'op' | 'aws-sm' | 'aws-ssm' | 'vault' | 'gcp-sm' | 'azure-kv'
export const SCHEMES: readonly Scheme[] = ['op', 'aws-sm', 'aws-ssm', 'vault', 'gcp-sm', 'azure-kv']

export interface OpReference {
  scheme: 'op'
  vault: string
  item: string
  section: string | null
  field: string
}
export interface AwsSmReference {
  scheme: 'aws-sm'
  secretId: string
  jsonKey: string | null
  stage: string | null
}
export interface AwsSsmReference {
  scheme: 'aws-ssm'
  name: string
}
export interface VaultReference {
  scheme: 'vault'
  mount: string
  path: string
  key: string
}
export interface GcpSmReference {
  scheme: 'gcp-sm'
  project: string
  secret: string
  version: string
}
export interface AzureKvReference {
  scheme: 'azure-kv'
  vault: string
  secret: string
  version: string | null
}

export type ReferenceParts =
  | OpReference
  | AwsSmReference
  | AwsSsmReference
  | VaultReference
  | GcpSmReference
  | AzureKvReference

/** A parsed reference, with the text from the manifest. */
export type Reference = ReferenceParts & { readonly raw: string }

export type ParsedValue =
  | { type: 'reference'; reference: Reference }
  | { type: 'literal'; value: string }
  | { type: 'error'; message: string }

/** The store names, for messages and `till status`. */
export const STORE_NAMES: Record<Scheme, string> = {
  op: '1Password',
  'aws-sm': 'AWS Secrets Manager',
  'aws-ssm': 'AWS SSM',
  vault: 'Vault',
  'gcp-sm': 'GCP Secret Manager',
  'azure-kv': 'Azure Key Vault',
}

const AZURE_VAULT = /^[a-zA-Z0-9-]{3,24}$/
const AZURE_SECRET = /^[a-zA-Z0-9-]+$/
const GCP_VERSION = /^(latest|[0-9]+)$/

function splitLast(text: string, sep: string): [string, string | null] {
  const at = text.lastIndexOf(sep)
  return at < 0 ? [text, null] : [text.slice(0, at), text.slice(at + 1)]
}

function splitFirst(text: string, sep: string): [string, string | null] {
  const at = text.indexOf(sep)
  return at < 0 ? [text, null] : [text.slice(0, at), text.slice(at + 1)]
}

type PartsResult = ReferenceParts | string

function parseOp(rest: string): PartsResult {
  const parts = rest.split('/')
  if (parts.length < 3 || parts.length > 4 || parts.some(p => p === ''))
    return 'an op:// reference has the form op://<vault>/<item>/[<section>/]<field>'
  const [vault, item, a, b] = parts as [string, string, string, string | undefined]
  return b === undefined
    ? { scheme: 'op', vault, item, section: null, field: a }
    : { scheme: 'op', vault, item, section: a, field: b }
}

function parseAwsSm(rest: string): PartsResult {
  const [head, stage] = splitLast(rest, '@')
  const [secretId, jsonKey] = splitFirst(head, '#')
  if (secretId === '' || jsonKey === '' || stage === '')
    return 'an aws-sm:// reference has the form aws-sm://<secret-id>[#<json-key>][@<stage>]'
  return { scheme: 'aws-sm', secretId, jsonKey, stage }
}

function parseAwsSsm(rest: string): PartsResult {
  if (rest === '' || rest === '/')
    return 'an aws-ssm:// reference has the form aws-ssm:///<parameter-name>'
  return { scheme: 'aws-ssm', name: rest }
}

function parseVault(rest: string): PartsResult {
  const [location, key] = splitFirst(rest, '#')
  const parts = location.split('/')
  if (!key || parts.length < 2 || parts.some(p => p === ''))
    return 'a vault:// reference has the form vault://<mount>/<path>#<key>'
  const [mount, ...path] = parts as [string, ...string[]]
  return { scheme: 'vault', mount, path: path.join('/'), key }
}

function parseGcpSm(rest: string): PartsResult {
  const [location, version] = splitLast(rest, '@')
  const parts = location.split('/')
  const badVersion = version !== null && !GCP_VERSION.test(version)
  if (parts.length !== 2 || parts.some(p => p === '') || badVersion)
    return 'a gcp-sm:// reference has the form gcp-sm://<project>/<secret>[@<version>]'
  return { scheme: 'gcp-sm', project: parts[0]!, secret: parts[1]!, version: version ?? 'latest' }
}

function parseAzureKv(rest: string): PartsResult {
  const [location, version] = splitLast(rest, '@')
  const parts = location.split('/')
  const badName = !AZURE_VAULT.test(parts[0]!) || !AZURE_SECRET.test(parts[1]!)
  if (parts.length !== 2 || badName || version === '')
    return 'an azure-kv:// reference has the form azure-kv://<vault-name>/<secret>[@<version>]'
  return { scheme: 'azure-kv', vault: parts[0]!, secret: parts[1]!, version }
}

const PARSERS: Record<Scheme, (rest: string) => PartsResult> = {
  op: parseOp,
  'aws-sm': parseAwsSm,
  'aws-ssm': parseAwsSsm,
  vault: parseVault,
  'gcp-sm': parseGcpSm,
  'azure-kv': parseAzureKv,
}

function parseParts(scheme: Scheme, rest: string): PartsResult {
  return PARSERS[scheme](rest)
}

/** Whether the text starts with a reference scheme. */
export function schemeOf(text: string): Scheme | null {
  for (const scheme of SCHEMES) if (text.startsWith(`${scheme}://`)) return scheme
  return null
}

/** A manifest value: a reference, a literal, or an error (E028). */
export function parseValue(raw: string): ParsedValue {
  if (raw.startsWith('literal:')) return { type: 'literal', value: raw.slice('literal:'.length) }
  const scheme = schemeOf(raw)
  if (scheme === null) return { type: 'literal', value: raw }
  const parts = parseParts(scheme, raw.slice(scheme.length + 3))
  if (typeof parts === 'string') return { type: 'error', message: parts }
  return { type: 'reference', reference: { ...parts, raw } }
}

/** A reference, or an Error for a value that is not a valid reference. */
export function parseReference(raw: string): Reference {
  const parsed = parseValue(raw)
  if (parsed.type === 'reference') return parsed.reference
  throw new Error(parsed.type === 'error' ? parsed.message : `not a reference: ${raw}`)
}

/** A short form of the reference for tables: the text after the scheme. */
export function shortReference(reference: Reference): string {
  return reference.raw.replace(/^[a-z-]+:\/\//, '')
}
