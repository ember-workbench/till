// GCP Secret Manager: `gcp-sm://<project>/<secret>[@<version>]`. The token comes from
// Application Default Credentials (google-auth-library), or GOOGLE_OAUTH_ACCESS_TOKEN.
// `describe` reads the version metadata only (secretmanager.versions.get), with no value.
import type {
  Description,
  DoctorCheck,
  GcpSmReference,
  Provider,
  ProviderContext,
  Reference,
  Resolution,
  StoreError,
} from '@till-ts/core'
import { groupBy, mapLimit, storeError } from '@till-ts/core'

export interface GcpOptions {
  fetch?: typeof fetch
  /** An access token. Default: the env var, then Application Default Credentials. */
  getToken?: (context: ProviderContext) => Promise<string>
  concurrency?: number
}

type Ref = GcpSmReference & { raw: string }

const API = 'https://secretmanager.googleapis.com/v1'

/**
 * The default credentials. The client keeps its token until the token expires. A client that
 * fails is dropped, so a process that runs for a long time finds the credentials of a new login.
 */
let auth: { getAccessToken(): Promise<string | null | undefined> } | undefined

async function defaultToken(context: ProviderContext): Promise<string> {
  if (context.env.GOOGLE_OAUTH_ACCESS_TOKEN) return context.env.GOOGLE_OAUTH_ACCESS_TOKEN
  const { GoogleAuth } = await import('google-auth-library')
  auth ??= new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] })
  try {
    const token = await auth.getAccessToken()
    if (!token) throw Object.assign(new Error('no token'), { name: 'NoToken' })
    return token
  } catch (error) {
    auth = undefined
    throw error
  }
}

export function gcpError(status: number, what: string): StoreError {
  if (status === 404) return storeError('not_found', `${what} is not found`)
  if (status === 403) return storeError('access_denied', `permission denied on ${what}`)
  if (status === 401)
    return storeError(
      'unauthenticated',
      'the GCP credentials are not valid. Run `gcloud auth application-default login`',
    )
  return storeError('unavailable', `GCP answered ${status} for ${what}`)
}

/** The version number at the end of a version name: `projects/1/secrets/s/versions/7`. */
const versionOf = (name: string | undefined) => name?.split('/').pop() ?? ''

/** The name of an error. Its text stays out of the messages. */
const nameOf = (error: unknown) => (error as { name?: string })?.name ?? 'Error'

/** A version, as the API gives it. The payload is only in the answer of `:access`. */
interface SecretVersion {
  name?: string
  payload?: { data?: string }
}

type Got<T> = { body: T } | { error: StoreError }

export function gcpSecretManager(options: GcpOptions = {}): Provider {
  const http = options.fetch ?? fetch
  const getToken = options.getToken ?? defaultToken
  const concurrency = options.concurrency ?? 8

  async function tokenFor(context: ProviderContext): Promise<Got<string>> {
    try {
      return { body: await getToken(context) }
    } catch (error) {
      return {
        error: storeError(
          'unauthenticated',
          `no GCP credentials (${nameOf(error)}). Run \`gcloud auth application-default login\``,
        ),
      }
    }
  }

  async function call(
    context: ProviderContext,
    ref: Ref,
    suffix: string,
  ): Promise<Got<SecretVersion>> {
    const token = await tokenFor(context)
    if ('error' in token) return token
    const url = `${API}/projects/${encodeURIComponent(ref.project)}/secrets/${encodeURIComponent(ref.secret)}/versions/${ref.version}${suffix}`
    try {
      const response = await http(url, {
        headers: { Authorization: `Bearer ${token.body}` },
        ...(context.signal ? { signal: context.signal } : {}),
      })
      if (response.ok) return { body: (await response.json()) as SecretVersion }
      if (response.status === 401) auth = undefined
      const what = `secret "${ref.project}/${ref.secret}" version ${ref.version}`
      return { error: gcpError(response.status, what) }
    } catch (error) {
      return {
        error: storeError('unavailable', `GCP Secret Manager cannot be reached (${nameOf(error)})`),
      }
    }
  }

  const groups = (references: Reference[]) => [
    ...groupBy(references as Ref[], r => `${r.project}/${r.secret}@${r.version}`).values(),
  ]

  async function resolve(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Resolution>()
    await mapLimit(groups(references), concurrency, async refs => {
      const got = await call(context, refs[0]!, ':access')
      const result: Resolution =
        'error' in got
          ? { ok: false, error: got.error }
          : {
              ok: true,
              value: new TextDecoder().decode(
                Uint8Array.from(atob(got.body.payload?.data ?? ''), c => c.charCodeAt(0)),
              ),
              version: versionOf(got.body.name),
            }
      for (const ref of refs) out.set(ref.raw, result)
    })
    return out
  }

  async function describe(references: Reference[], context: ProviderContext) {
    const out = new Map<string, Description>()
    await mapLimit(groups(references), concurrency, async refs => {
      const got = await call(context, refs[0]!, '')
      const result: Description =
        'error' in got
          ? { ok: false, error: got.error }
          : { ok: true, version: versionOf(got.body.name) }
      for (const ref of refs) out.set(ref.raw, result)
    })
    return out
  }

  return {
    scheme: 'gcp-sm',
    name: 'GCP Secret Manager',
    resolve,
    describe,
    async doctor(context): Promise<DoctorCheck[]> {
      try {
        await getToken(context)
        return [{ ok: true, label: 'GCP credentials: found' }]
      } catch {
        return [
          {
            ok: false,
            label: 'GCP credentials: not found',
            hint: 'Run `gcloud auth application-default login`, or run with a service account',
          },
        ]
      }
    },
  }
}

export const provider: Provider = gcpSecretManager()
