// @till-ts/cli: `till`. `main()` takes the arguments and the world (see `Deps`), so the tests run
// each command with fake stores, a fake clock and fake processes.
import { check } from './commands/check.js'
import { gen, init, scan } from './commands/files.js'
import { doctor, get, status } from './commands/info.js'
import { run } from './commands/run.js'
import { sync } from './commands/sync.js'
import { watch } from './commands/watch.js'
import type { Deps } from './context.js'
import { UsageError, VERSION, defaultDeps } from './context.js'

export type { Deps, Writer } from './context.js'
export { VERSION, defaultDeps, defaultProviders } from './context.js'
export { redactor } from './commands/run.js'
export { guess, parseDotenv, scanDirectory } from './commands/files.js'
export { planSync, markerName } from './sync/plan.js'
export { ADAPTERS, RECORD } from './sync/targets.js'

const COMMANDS: Record<string, (argv: string[], deps: Deps) => Promise<number>> = {
  init,
  run,
  check,
  status,
  get,
  gen,
  scan,
  sync,
  doctor,
  watch,
}

export const HELP = `till ${VERSION}: one manifest for the secrets and the settings of an app.

Usage: till <command> [options]

  init [--from .env]                    write a till.yml
  run [-e ENV] [--redact] [--watch] -- CMD
                                        start CMD with the values in its env
  check [-e ENV | --all] [--refs-only]  resolve and type-check each key
  status [--versions]                   the keys, environments, targets and generated files
  get KEY [-e ENV] [--reveal]           one key: its source and version
  gen [--check]                         write the typed modules (TS, Ruby, Python)
  scan DIR [-e ENV]                     find secret values in a build
  sync TARGET [-e ENV] [--plan] [--prune]
                                        write the values to a deploy target
  doctor                                check the stores, the CLIs and the credentials
  watch [-e ENV] [--once]               send live updates through Dovetail

Common options: -e, --env ENV (or TILL_ENV), -f, --manifest PATH (or TILL_MANIFEST).
Till prints no value. Docs: https://ember-workbench.dev/till/guide/
`

/** The commands that need no manifest: help and version. It gives the exit code, or `undefined`. */
function builtin(command: string | undefined, deps: Deps): number | undefined {
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    deps.stdout.write(HELP)
    return command ? 0 : 2
  }
  if (command === '--version' || command === '-V' || command === 'version') {
    deps.stdout.write(`${VERSION}\n`)
    return 0
  }
  return undefined
}

/** Prints an error of a command, and gives its exit code. */
function failure(command: string, error: unknown, deps: Deps): number {
  if (error instanceof UsageError) {
    deps.stderr.write(`till ${command}: ${error.message}\n`)
    return error.code
  }
  // A store or a target error: the name and the message, which never hold a value.
  deps.stderr.write(`till ${command}: ${(error as Error).name}: ${(error as Error).message}\n`)
  return 1
}

export async function main(argv: string[], deps: Deps = defaultDeps()): Promise<number> {
  const [command, ...rest] = argv
  const done = builtin(command, deps)
  if (done !== undefined) return done
  const handler = Object.hasOwn(COMMANDS, command!) ? COMMANDS[command!] : undefined
  if (!handler) {
    deps.stderr.write(`till: unknown command "${command}". Run \`till help\`.\n`)
    return 2
  }
  try {
    return await handler(rest, deps)
  } catch (error) {
    return failure(command!, error, deps)
  }
}
