// @till-ts/vite: the public config of till.yml for browser code, and two guards.
//
//   // vite.config.mjs
//   import { till } from '@till-ts/vite'
//   export default defineConfig({ plugins: [ember(), till({ mode: 'bake' })] })
//
//   // browser code
//   import config from 'virtual:till/public'   // the public keys only
//
// Guard 2 (the build): a read of import.meta.env.X or process.env.X fails the build when X is a
// secret or server key. Guard 3 (the values): after the build, the plugin looks for each secret
// value in the output, as `till scan` does.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

import type { Json, ScanFind, ScanSecret } from '@till-ts/core'
import {
  MIN_SCAN_LENGTH,
  PUBLIC_CONFIG_ID,
  injectPublicHtml,
  scanTargets,
  scanText,
  typeFor,
} from '@till-ts/core'
import type { KeyModel, ManifestModel } from '@till-ts/core/manifest'
import { parseManifest } from '@till-ts/core/manifest'
import type { Plugin, ResolvedConfig } from 'vite'

export const VIRTUAL_ID = 'virtual:till/public'
const RESOLVED_ID = `\0${VIRTUAL_ID}`

export interface TillPluginOptions {
  /**
   * `bake`: the values go into the JS bundle at build time (one build for each environment;
   * run the build under `till run`). `inject` (the default): index.html has an empty tag that
   * the server fills at serve time (one build for all environments).
   */
  mode?: 'bake' | 'inject'
  /** The path of till.yml. Default: till.yml in the Vite root or a parent. */
  manifest?: string
  /** Guard 3: look for secret values in the output after a build. Default: true. */
  scan?: boolean
  /** The env vars. Default: process.env. */
  source?: Record<string, string | undefined>
}

function findManifest(root: string, given: string | undefined): string {
  if (given) return resolve(root, given)
  let dir = resolve(root)
  for (;;) {
    const path = join(dir, 'till.yml')
    if (existsSync(path)) return path
    const parent = dirname(dir)
    if (parent === dir)
      throw new Error(
        `[till] no till.yml in ${root} or a parent directory. Run \`till init\`, or give the manifest option.`,
      )
    dir = parent
  }
}

/** The public config from the env vars: typed, as JSON. Reports the keys that are missing or bad. */
export function publicFromEnv(keys: KeyModel[], source: Record<string, string | undefined>) {
  const config: Record<string, Json> = {}
  const missing: string[] = []
  const invalid: string[] = []
  for (const key of keys.filter(k => k.kind === 'public')) {
    const raw = source[key.name] ?? key.default
    if (raw === undefined) {
      if (!key.optional) missing.push(key.name)
      continue
    }
    const type = typeFor(key.type, key.values)
    try {
      config[key.name] = type.toJson(type.coerce(raw))
    } catch {
      invalid.push(key.name)
    }
  }
  return { config, missing, invalid }
}

const SOURCE_FILE = /\.(m?[jt]sx?|c[jt]s|g[jt]s|vue|svelte|hbs)$/
// Vite gives each inline script of a page this id. The text of the page is not code.
const INLINE_SCRIPT = /\.html\?html-proxy\b.*\.js$/
const ENV_READ =
  /\b(import\.meta|process)(?:\?\.|\.)env(?:(?:\?\.|\.)([A-Za-z_$][\w$]*)|(?:\?\.)?\[\s*(['"`])([A-Za-z_$][\w$]*)\3\s*\])/g

export interface EnvRead {
  expression: string
  key: string
  kind: 'secret' | 'server'
  line: number
  column: number
}

/** Guard 2: each read of a secret or server key through import.meta.env or process.env. */
export function findEnvReads(code: string, kinds: ReadonlyMap<string, string>): EnvRead[] {
  const reads: EnvRead[] = []
  for (const match of code.matchAll(ENV_READ)) {
    const key = match[2] ?? match[4]!
    const kind = kinds.get(key)
    if (kind !== 'secret' && kind !== 'server') continue
    const before = code.slice(0, match.index)
    const line = before.split('\n').length
    reads.push({
      expression: `${match[1]}.env.${key}`,
      key,
      kind,
      line,
      column: match.index - before.lastIndexOf('\n'),
    })
  }
  return reads
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

/** Guard 3: the secret values in the files of a directory. */
export function scanOutput(dir: string, secrets: ScanSecret[]): ScanFind[] {
  const finds: ScanFind[] = []
  for (const file of walk(dir)) {
    if (statSync(file).size > 50 * 1024 * 1024) continue
    finds.push(...scanText(readFileSync(file, 'utf8'), relative(dir, file), secrets))
  }
  return finds
}

function secretsIn(manifest: ManifestModel, source: Record<string, string | undefined>) {
  return manifest.keys
    .filter(k => k.kind === 'secret' && source[k.name] !== undefined)
    .map(k => ({ key: k.name, value: source[k.name]! }))
}

function shortMessage(count: number): string {
  const [values, them] = count === 1 ? ['value is', 'it'] : ['values are', 'them']
  return `[till] ${count} secret ${values} shorter than ${MIN_SCAN_LENGTH} characters. The scan does not look for ${them}.`
}

/** The message for the finds: the key, the file and the form, never the value. */
function findsMessage(out: string, finds: ScanFind[]): string {
  const lines = finds.map(
    f => `  ${f.key} (secret) in ${out}/${f.file}${f.form === 'text' ? '' : `, ${f.form}`}`,
  )
  const values = finds.length === 1 ? 'value' : 'values'
  return `[till] scan of ${out}/: ${finds.length} secret ${values} found\n${lines.join('\n')}\nRemove the value from browser code. If an older build shipped it, rotate the key.`
}

const EMPTY_TAG = `<script type="application/json" id="${PUBLIC_CONFIG_ID}"></script>`

export function till(options: TillPluginOptions = {}): Plugin {
  const mode = options.mode ?? 'inject'
  const source = options.source ?? process.env
  let config: ResolvedConfig
  let manifest: ManifestModel
  let kinds: Map<string, string>

  const publicConfig = (strict: boolean, warn: (message: string) => void) => {
    const { config: values, missing, invalid } = publicFromEnv(manifest.keys, source)
    const problems = [
      ...missing.map(k => `${k} is missing`),
      ...invalid.map(k => `${k} does not have its type`),
    ]
    if (problems.length > 0) {
      const message = `[till] public keys: ${problems.join(', ')}. Run the build under \`till run\`.`
      if (strict) throw new Error(message)
      warn(message)
    }
    return values
  }

  return {
    name: 'till',
    enforce: 'pre',

    configResolved(resolved) {
      config = resolved
      const path = findManifest(resolved.root, options.manifest)
      const parsed = parseManifest(readFileSync(path, 'utf8'))
      if (!parsed.ok)
        throw new Error(`[till] ${path} is not valid. Run \`till check\` for the errors.`)
      manifest = parsed.manifest
      kinds = new Map(manifest.keys.map(k => [k.name, k.kind]))
    },

    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_ID : undefined
    },

    load(id) {
      if (id !== RESOLVED_ID) return undefined
      if (mode === 'bake') {
        const values = publicConfig(config.command === 'build', message => this.warn(message))
        return `const config = Object.freeze(${JSON.stringify(values)})\nexport default config\n`
      }
      // Inject mode: the server filled the tag. A page with no tag or an empty tag gives {}.
      return [
        `let config = {}`,
        `const element = typeof document === 'undefined' ? null : document.getElementById(${JSON.stringify(PUBLIC_CONFIG_ID)})`,
        `if (element && element.textContent && element.textContent.trim()) {`,
        `  try { config = JSON.parse(element.textContent) } catch { console.warn('Till: the till-public tag does not hold JSON') }`,
        `}`,
        `export default Object.freeze(config)`,
        ``,
      ].join('\n')
    },

    transform(code, id) {
      if (id.startsWith('\0') || id.includes('/node_modules/')) return undefined
      const file = id.split('?')[0]!
      if (!SOURCE_FILE.test(file) && !INLINE_SCRIPT.test(id)) return undefined
      const reads = findEnvReads(code, kinds)
      if (reads.length === 0) return undefined
      const where = relative(config.root, file)
      const lines = reads.map(
        r => `${where}:${r.line}:${r.column}\n  ${r.expression} is kind "${r.kind}".`,
      )
      this.error({
        message: `[till] ${lines.join('\n')}\n  Browser code can read only public keys.`,
        id,
        loc: { file, line: reads[0]!.line, column: reads[0]!.column - 1 },
      })
    },

    transformIndexHtml(html) {
      if (mode !== 'inject') return html
      // The dev server is the server: it fills the tag from its own env. A build keeps the tag
      // empty, for the server to fill.
      if (config.command === 'serve')
        return injectPublicHtml(
          html,
          publicConfig(false, message => config.logger.warn(message)),
        )
      return /id=["']till-public["']/.test(html)
        ? html
        : html.replace(/<\/head>/i, `${EMPTY_TAG}</head>`)
    },

    closeBundle() {
      if (config.command !== 'build' || options.scan === false) return
      const outDir = resolve(config.root, config.build.outDir)
      if (!existsSync(outDir)) return
      const secrets = secretsIn(manifest, source)
      if (secrets.length === 0) {
        config.logger.warn(
          '[till] scan skipped: no secret value is in the env. Run the build under `till run` for the scan.',
        )
        return
      }
      const finds = scanOutput(outDir, secrets)
      const out = relative(config.root, outDir) || '.'
      const short = secrets.length - scanTargets(secrets).length
      if (short > 0) config.logger.warn(shortMessage(short))
      if (finds.length > 0) throw new Error(findsMessage(out, finds))
      config.logger.info(`[till] scan of ${out}/: no secret value found`)
    },
  }
}

export default till
