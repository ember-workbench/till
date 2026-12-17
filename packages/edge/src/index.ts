// @till-ts/edge: typed access to the env of Cloudflare Workers, Vercel Edge and Deno Deploy.
//
//   const env = tillEnv(manifest, bindings)   // typed, checked one time for each isolate
//
// Edge code starts with no `till run` in front of it, so the platform holds the values:
// `till sync` puts them there.
import type { Json, TillEnvOf, TillPublicOf, TypedManifest } from '@till-ts/core'
import {
  TillMissingKeysError,
  checkEnv,
  injectPublicHtml,
  publicConfig,
  safeJson,
} from '@till-ts/core'

export { TillMissingKeysError }

export interface TillEnvOptions {
  /** The last line of the error, for example "Run `till sync cloudflare-api -e production`." */
  hint?: string
}

const cache = new WeakMap<object, WeakMap<TypedManifest, object>>()

declare const Deno: { env: { toObject(): Record<string, string> } } | undefined
declare const process: { env: Record<string, string | undefined> } | undefined

/** The env of the runtime: Deno.env, or process.env (Vercel Edge). */
export function runtimeEnv(): Record<string, unknown> {
  if (typeof Deno !== 'undefined' && Deno?.env) return Deno.env.toObject()
  if (typeof process !== 'undefined' && process?.env) return process.env
  throw new Error('Till: give the bindings of the Worker to tillEnv(manifest, bindings)')
}

function jsonText(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  // A Workers var can be a JSON object (wrangler [vars]). A binding (KV, D1, a service) is not
  // a key of the manifest, so it is never read.
  return jsonText(value)
}

function sourceOf(
  manifest: TypedManifest,
  bindings: Record<string, unknown>,
): Record<string, string | undefined> {
  const source: Record<string, string | undefined> = {}
  for (const name of manifest.names) source[name] = textOf(bindings[name])
  return source
}

function freezeEnv(values: Record<string, unknown>, keyCount: number): object {
  return Object.freeze(
    Object.defineProperty({ ...values }, Symbol.for('nodejs.util.inspect.custom'), {
      value: () => `TillEnv(${keyCount} keys)`,
      enumerable: false,
    }),
  )
}

/**
 * The typed env of a manifest over the bindings of a Worker, or the env of Vercel Edge or Deno
 * Deploy. The check runs one time for each bindings object. A missing key or a bad value throws
 * {@link TillMissingKeysError}, with no value in it.
 */
export function tillEnv<M extends TypedManifest>(
  manifest: M,
  bindings: Record<string, unknown> = runtimeEnv(),
  options: TillEnvOptions = {},
): TillEnvOf<M> {
  let byManifest = cache.get(bindings)
  const hit = byManifest?.get(manifest)
  if (hit) return hit as TillEnvOf<M>
  const values = checkEnv(manifest, sourceOf(manifest, bindings), {
    where: 'in bindings',
    hint: options.hint ?? 'Run `till sync` for the target of this environment.',
  }) as Record<string, unknown>
  const env = freezeEnv(values, manifest.names.length)
  if (!byManifest) cache.set(bindings, (byManifest = new WeakMap()))
  byManifest.set(manifest, env)
  return env as TillEnvOf<M>
}

/** The public keys of the env, as JSON values. */
export function publicValues<M extends TypedManifest>(
  manifest: M,
  env: TillEnvOf<M> | TillPublicOf<M>,
): Record<string, Json> {
  return publicConfig(manifest, env as Record<string, unknown>)
}

interface Rewriter {
  on(
    selector: string,
    handlers: {
      element(element: { setInnerContent(content: string, options: { html: boolean }): void }): void
    },
  ): Rewriter
  transform(response: Response): Response
}
declare const HTMLRewriter: (new () => Rewriter) | undefined

function rewriteWithRewriter(response: Response, config: Record<string, Json>): Response {
  return new HTMLRewriter!()
    .on('script#till-public', {
      element(element) {
        element.setInnerContent(safeJson(config), { html: true })
      },
    })
    .transform(response)
}

async function replaceInText(response: Response, config: Record<string, Json>): Promise<Response> {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  return new Response(injectPublicHtml(await response.text(), config), {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * Fills the empty `<script type="application/json" id="till-public">` of an HTML response with
 * the public keys (inject mode). It uses HTMLRewriter on Workers, which streams the page, and a
 * text replace on other runtimes.
 */
export async function injectPublic<M extends TypedManifest>(
  response: Response,
  manifest: M,
  env: TillEnvOf<M> | TillPublicOf<M>,
): Promise<Response> {
  if (!/text\/html/i.test(response.headers.get('content-type') ?? '')) return response
  const config = publicValues(manifest, env)
  if (typeof HTMLRewriter !== 'undefined' && HTMLRewriter)
    return rewriteWithRewriter(response, config)
  return replaceInText(response, config)
}
