// `till check [-e ENV | --all] [--refs-only] [--json] [-v]`: resolve and type-check each key.
// It prints no value. It exits with 1 if a key does not pass.
import type { ResolveResult } from '@till-ts/core/manifest'
import { resolveEnvironment } from '@till-ts/core/manifest'

import type { Chosen, Deps } from '../context.js'
import { chooseEnv, loadManifest, parseArgs, plural, seconds, style } from '../context.js'
import { header, keyLines, passes, problemOf, sourceLabel, summary } from './report.js'

interface Options {
  json: boolean
  refsOnly: boolean
  verbose: boolean
}

/** The JSON of one environment. It has no value. */
function jsonReport(chosen: Chosen, result: ResolveResult) {
  return {
    environment: chosen.environment.name,
    ok: result.ok,
    keys: result.keys.map(r => ({
      key: r.key.name,
      kind: r.key.kind,
      type: r.key.type,
      source: sourceLabel(r)[0],
      status: r.status,
      ...(r.version ? { version: r.version } : {}),
      ...(problemOf(r) ? { problem: problemOf(r) } : {}),
    })),
  }
}

function printText(
  deps: Deps,
  shown: { chosen: Chosen; result: ResolveResult; elapsed: number },
  options: Options,
): void {
  const { chosen, result, elapsed } = shown
  const s = style(deps.stdout, deps.env)
  const mode = options.refsOnly ? ' · references only' : ''
  deps.stdout.write(`${header(chosen)}${mode}\n`)
  if (result.ok && !options.verbose) {
    const stores = result.stores.length
    deps.stdout.write(
      `  ${s.ok} ${result.keys.filter(passes).length} of ${plural(result.keys.length, 'key')} pass · ${plural(stores, 'store')} · ${seconds(elapsed)}\n`,
    )
    return
  }
  for (const line of keyLines(result, s)) deps.stdout.write(`${line}\n`)
  deps.stdout.write(`\n${summary(result)} No value was printed.\n`)
}

export async function check(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['all', 'refs-only', 'json', 'verbose'],
    values: ['env', 'manifest'],
    aliases: { e: 'env', f: 'manifest', v: 'verbose' },
  })
  const loaded = loadManifest(deps, args.values.get('manifest'))
  const options: Options = {
    json: args.flags.has('json'),
    refsOnly: args.flags.has('refs-only'),
    verbose: args.flags.has('verbose'),
  }
  const envs = args.flags.has('all')
    ? loaded.manifest.environments.map(e => chooseEnv(deps, loaded, e.name))
    : [chooseEnv(deps, loaded, args.values.get('env'))]

  let failed = false
  const json: unknown[] = []
  for (const chosen of envs) {
    const started = deps.now()
    const result: ResolveResult = await resolveEnvironment(
      loaded.manifest,
      chosen.environment,
      deps.providers,
      chosen.context,
      { describeOnly: options.refsOnly },
    )
    if (!result.ok) failed = true
    if (options.json) json.push(jsonReport(chosen, result))
    else printText(deps, { chosen, result, elapsed: deps.now() - started }, options)
  }
  if (options.json)
    deps.stdout.write(`${JSON.stringify(args.flags.has('all') ? json : json[0], null, 2)}\n`)
  return failed ? 1 : 0
}
