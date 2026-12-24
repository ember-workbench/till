// Azure Key Vault: `azure-kv://<vault-name>/<secret>[@<version>]`. The token comes from
// DefaultAzureCredential (@azure/identity): env vars, a managed identity, or `az login`.
// `describe` lists the versions (metadata, no value) and takes the newest enabled one.
import type {
  AzureKvReference,
  Description,
  DoctorCheck,
  Provider,
  ProviderContext,
  Reference,
  Resolution,
  StoreError,
} from '@till-ts/core'
import { groupBy, mapLimit, storeError } from '@till-ts/core'

export interface AzureOptions {
  fetch?: typeof fetch
  /** An access token for https://vault.azure.net. Default: DefaultAzureCredential. */
  getToken?: (context: ProviderContext) => Promise<string>
  concurrency?: number
}

type Ref = AzureKvReference & { raw: string }

const API_VERSION = '7.5'
const SCOPE = 'https://vault.azure.net/.default'

let credential: { getToken(scope: string): Promise<{ token: string } | null> } | undefined

async function defaultToken(): Promise<string> {
  if (!credential) {
    const { DefaultAzureCredential } = await import('@azure/identity')
    // A second call can come here during the import: it uses the same credential.
    credential ??= new DefaultAzureCredential()
  }
  const token = await credential.getToken(SCOPE)
  if (!token) throw Object.assign(new Error('no token'), { name: 'NoToken' })
  return token.token
}

export function azureError(status: number, what: string): StoreError {
  if (status === 404) return storeError('not_found', `${what} is not found`)
  if (status === 403) return storeError('access_denied', `permission denied on ${what}`)
  if (status === 401)
    return storeError('unauthenticated', 'the Azure credentials are not valid. Run `az login`')
  return storeError('unavailable', `Azure Key Vault answered ${status} for ${what}`)
}

const versionOf = (id: string | undefined) => id?.split('/').pop() ?? ''

interface VersionItem {
  id?: string
  attributes?: { enabled?: boolean; created?: number }
}

interface VersionPage {
  value?: VersionItem[]
  nextLink?: string
}

const createdAt = (item: VersionItem) => item.attributes?.created ?? 0

function newestEnabled(items: VersionItem[]): VersionItem | undefined {
  return items
    .filter(i => i.attributes?.enabled !== false)
    .sort((a, b) => createdAt(b) - createdAt(a))[0]
}

/** The name of an error. Its text stays out of the messages. */
const nameOf = (error: unknown) => (error as { name?: string })?.name ?? 'Error'

type Got<T> = { body: T } | { error: StoreError }

export function azureKeyVault(options: AzureOptions = {}): Provider {
  const http = options.fetch ?? fetch
  const getToken = options.getToken ?? (() => defaultToken())
  const concurrency = options.concurrency ?? 8

  async function tokenFor(context: ProviderContext): Promise<Got<string>> {
    try {
      return { body: await getToken(context) }
    } catch (error) {
      const message = `no Azure credentials (${nameOf(error)}). Run \`az login\``
      return { error: storeError('unauthenticated', message) }
    }
  }

  async function call<T>(context: ProviderContext, url: string, what: string): Promise<Got<T>> {
    const token = await tokenFor(context)
    if ('error' in token) return token
    try {
      const response = await http(url, {
        headers: { Authorization: `Bearer ${token.body}` },
        ...(context.signal ? { signal: context.signal } : {}),
      })
      if (!response.ok) return { error: azureError(response.status, what) }
      return { body: (await response.json()) as T }
    } catch (error) {
      return {
        error: storeError('unavailable', `Azure Key Vault cannot be reached (${nameOf(error)})`),
      }
    }
  }

  const base = (ref: Ref) => `https://${ref.vault}.vault.azure.net/secrets/${ref.secret}`
  const what = (ref: Ref) => `secret "${ref.secret}" in vault "${ref.vault}"`
  const groups = (references: Reference[]) => [
    ...groupBy(references as Ref[], r => `${r.vault}/${r.secret}@${r.version ?? ''}`).values(),
  ]

  async function resolve(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Resolution>()
    await mapLimit(groups(references), concurrency, async refs => {
      const ref = refs[0]!
      const got = await call<{ value?: string; id?: string }>(
        context,
        `${base(ref)}/${ref.version ?? ''}?api-version=${API_VERSION}`,
        what(ref),
      )
      const result: Resolution =
        'error' in got
          ? { ok: false, error: got.error }
          : { ok: true, value: got.body.value ?? '', version: versionOf(got.body.id) }
      for (const r of refs) out.set(r.raw, result)
    })
    return out
  }

  /** All the versions of a secret, or the error of the page that failed. */
  async function listVersions(context: ProviderContext, ref: Ref): Promise<Got<VersionItem[]>> {
    const items: VersionItem[] = []
    let url: string | undefined = `${base(ref)}/versions?api-version=${API_VERSION}&maxresults=25`
    while (url) {
      const page: Got<VersionPage> = await call(context, url, what(ref))
      if ('error' in page) return page
      items.push(...(page.body.value ?? []))
      url = page.body.nextLink
    }
    return { body: items }
  }

  async function currentVersion(context: ProviderContext, ref: Ref): Promise<Description> {
    if (ref.version) return { ok: true, version: ref.version }
    const versions = await listVersions(context, ref)
    if ('error' in versions) return { ok: false, error: versions.error }
    const newest = newestEnabled(versions.body)
    return newest
      ? { ok: true, version: versionOf(newest.id) }
      : { ok: false, error: storeError('not_found', `${what(ref)} has no enabled version`) }
  }

  async function describe(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Description>()
    await mapLimit(groups(references), concurrency, async refs => {
      const result = await currentVersion(context, refs[0]!)
      for (const r of refs) out.set(r.raw, result)
    })
    return out
  }

  return {
    scheme: 'azure-kv',
    name: 'Azure Key Vault',
    resolve,
    describe,
    async doctor(context): Promise<DoctorCheck[]> {
      try {
        await getToken(context)
        return [{ ok: true, label: 'Azure credentials: found' }]
      } catch {
        return [
          {
            ok: false,
            label: 'Azure credentials: not found',
            hint: 'Run `az login`, or run with a managed identity',
          },
        ]
      }
    },
  }
}

export const provider: Provider = azureKeyVault()
