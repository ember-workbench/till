// `till run [-e ENV] [--redact] [--watch] [--on-change CMD] -- CMD`: resolve the environment,
// then start the command with each value in its env. No file is written. Till's own lines go to
// stderr; stdout belongs to the command.
import type { ChildProcess } from 'node:child_process'

import type { ResolveResult } from '@till-ts/core/manifest'
import { resolveEnvironment } from '@till-ts/core/manifest'

import type { Chosen, Deps, Parsed, Writer } from '../context.js'
import {
  UsageError,
  chooseEnv,
  loadManifest,
  parseArgs,
  parseInterval,
  plural,
  seconds,
  style,
  table,
} from '../context.js'
import { header, keyLines, sourceGroups, summary } from './report.js'

/**
 * Moves the cut of a text back to the start of a secret that is not complete before the cut. The
 * rest of that secret is after the cut, or comes with the next chunk.
 */
function cutBefore(text: string, cut: number, values: string[]): number {
  for (const value of values) {
    let at = text.indexOf(value[0]!, Math.max(0, cut - value.length + 1))
    while (at >= 0 && at < cut) {
      // The new cut can be in the middle of a different secret, so check each one again.
      if (value.startsWith(text.slice(at, at + value.length))) return cutBefore(text, at, values)
      at = text.indexOf(value[0]!, at + 1)
    }
  }
  return cut
}

/** Masks the secret values in a stream of text, line by line. */
export function redactor(secrets: { key: string; value: string }[]) {
  const targets = secrets
    .filter(s => s.value.length >= 4)
    .sort((a, b) => b.value.length - a.value.length)
  const values = targets.map(s => s.value)
  let carry = ''
  const mask = (text: string) =>
    targets.reduce((t, s) => t.split(s.value).join(`[till:${s.key}]`), text)
  return {
    push(chunk: string): string {
      const text = carry + chunk
      const cut = cutBefore(text, text.lastIndexOf('\n') + 1, values)
      carry = text.slice(cut)
      return mask(text.slice(0, cut))
    },
    end(): string {
      const rest = mask(carry)
      carry = ''
      return rest
    },
  }
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

/** What stays the same for the life of `till run`. */
interface RunContext {
  deps: Deps
  chosen: Chosen
  command: string[]
  redact: boolean
  say: (text: string) => void
  onChange: string | undefined
  interval: number
  maxDelay: number
}

/** What changes: the child, the values it got, and the end of the run. */
interface RunState {
  child: ChildProcess
  result: ResolveResult
  restarting: boolean
  stop: boolean
  finish: (code: number) => void
}

const childEnv = (ctx: RunContext, r: ResolveResult) => ({
  ...ctx.deps.env,
  ...r.envVars,
  TILL_ENV: ctx.chosen.environment.name,
  TILL_RUN: '1',
})

const secretsOf = (r: ResolveResult) =>
  r.keys
    .filter(k => k.key.kind === 'secret' && k.raw !== undefined)
    .map(k => ({ key: k.key.name, value: k.raw! }))

/** A command, and whether the shell reads it. */
interface Launch {
  command: string
  args: string[]
  shell: boolean
}

/** Starts a command with the values in its env. Its output has no secret with `--redact`. */
function launch(ctx: RunContext, r: ResolveResult, { command, args, shell }: Launch): ChildProcess {
  const { deps } = ctx
  const child = deps.spawn(command, args, {
    env: childEnv(ctx, r),
    stdio: ctx.redact ? ['inherit', 'pipe', 'pipe'] : 'inherit',
    shell,
  })
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (cannotStart(child)) deps.stderr.write(`till run: ${command} cannot start (${error.code})\n`)
  })
  if (ctx.redact) {
    maskStream(child.stdout, deps.stdout, r)
    maskStream(child.stderr, deps.stderr, r)
  }
  return child
}

function maskStream(from: ChildProcess['stdout'], to: Writer, r: ResolveResult): void {
  const mask = redactor(secretsOf(r))
  from?.setEncoding('utf8')
  from?.on('data', (chunk: string) => to.write(mask.push(chunk)))
  from?.on('end', () => to.write(mask.end()))
}

const start = (ctx: RunContext, r: ResolveResult): ChildProcess =>
  launch(ctx, r, {
    command: ctx.command[0]!,
    args: ctx.command.slice(1),
    shell: process.platform === 'win32',
  })

/** An `error` event of a child with no process id: the command did not start, and has no `exit`. */
const cannotStart = (c: ChildProcess) => c.pid === undefined

/** The exit code of a child, or the code that a shell gives when a command cannot start. */
const exited = (c: ChildProcess) =>
  new Promise<number>(resolve => {
    c.on('exit', (code, signal) =>
      resolve(code ?? (signal ? 128 + (signalNumber(signal) ?? 1) : 1)),
    )
    c.on('error', (error: NodeJS.ErrnoException) => {
      if (cannotStart(c)) resolve(error.code === 'ENOENT' ? 127 : 126)
    })
  })

/** The run ends with the exit code of the child, unless the child is old or is restarting. */
async function follow(state: RunState, c: ChildProcess): Promise<void> {
  const code = await exited(c)
  if (state.restarting || c !== state.child) return
  state.stop = true
  state.finish(code)
}

function resolveAll(ctx: RunContext): Promise<ResolveResult> {
  const { manifest, environment, context } = ctx.chosen
  return resolveEnvironment(manifest, environment, ctx.deps.providers, context)
}

async function describe(ctx: RunContext) {
  const { chosen } = ctx
  return resolveEnvironment(
    chosen.manifest,
    chosen.environment,
    ctx.deps.providers,
    chosen.context,
    {
      describeOnly: true,
    },
  )
}

/** The versions of the keys, or `undefined` when the stores cannot be read. */
async function readVersions(ctx: RunContext): Promise<Map<string, string> | undefined> {
  try {
    return versionsOf(await describe(ctx))
  } catch {
    return undefined
  }
}

function changedKeys(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...after].filter(([k, v]) => before.get(k) !== v).map(([k]) => k)
}

/** Stops the child, waits for its end, and starts it again with the new values. */
async function restart(ctx: RunContext, state: RunState, changed: string[]): Promise<void> {
  const { deps, say } = ctx
  const delay = Math.round(deps.random() * ctx.maxDelay)
  say(`Till: ${changed.join(', ')} changed. Restart ${ctx.command[0]} in ${seconds(delay)}.`)
  await deps.sleep(delay)
  if (state.stop) return
  state.restarting = true
  const old = state.child
  const done = exited(old)
  old.kill('SIGTERM')
  await done
  state.child = start(ctx, state.result)
  state.restarting = false
  void follow(state, state.child)
}

/**
 * Runs the `--on-change` command, or restarts the child, with the values that changed. It gives
 * false when a store did not give a value: the next interval tries again.
 */
async function reload(ctx: RunContext, state: RunState, changed: string[]): Promise<boolean> {
  const { say } = ctx
  const fresh = await resolveAll(ctx)
  if (!fresh.ok) {
    say(
      `Till: ${changed.join(', ')} changed, but ${summary(fresh)} The command keeps the old values.`,
    )
    return !fresh.keys.some(k => k.status === 'error')
  }
  state.result = fresh
  if (!ctx.onChange) {
    await restart(ctx, state, changed)
    return true
  }
  say(`Till: ${changed.join(', ')} changed. Run ${ctx.onChange}.`)
  await exited(launch(ctx, fresh, { command: ctx.onChange, args: [], shell: true }))
  return true
}

async function watchVersions(ctx: RunContext, state: RunState): Promise<void> {
  let versions = (await readVersions(ctx)) ?? versionsOf(state.result)
  while (!state.stop) {
    await ctx.deps.sleep(ctx.interval)
    if (state.stop) return
    const next = await readVersions(ctx)
    if (!next) continue
    const changed = changedKeys(versions, next)
    if (changed.length === 0) continue
    // A key that the store did not describe keeps its old version.
    if (await reload(ctx, state, changed)) versions = new Map([...versions, ...next])
  }
}

function failedStart(ctx: RunContext, result: ResolveResult): number {
  const { stderr } = ctx.deps
  const s = style(stderr, ctx.deps.env)
  stderr.write(`${header(ctx.chosen)}\n`)
  for (const line of keyLines(result, s)) stderr.write(`${line}\n`)
  stderr.write(`\n${summary(result)} ${ctx.command[0]} did not start. No value was printed.\n`)
  return 1
}

function announce(ctx: RunContext, result: ResolveResult, elapsed: number): void {
  const { say, command } = ctx
  const s = style(ctx.deps.stderr, ctx.deps.env)
  say(header(ctx.chosen))
  const groups = sourceGroups(result).map(([label, n]) => [s.ok, label, plural(n, 'key')])
  for (const line of table(groups, '  ')) say(line)
  say(
    `  ${s.ok} ${result.keys.length} of ${plural(result.keys.length, 'key')} resolved, types valid · ${seconds(elapsed)}`,
  )
  say(
    `Start ${command.join(' ')} with ${plural(Object.keys(result.envVars).length, 'env var')}. No file written.`,
  )
}

function makeContext(args: Parsed, deps: Deps, chosen: Chosen, command: string[]): RunContext {
  const interval = parseInterval(args.values.get('interval') ?? '')
  return {
    deps,
    chosen,
    command,
    redact: args.flags.has('redact') || (deps.env.CI === 'true' && !args.flags.has('no-redact')),
    say: text => {
      if (!args.flags.has('quiet')) deps.stderr.write(`${text}\n`)
    },
    onChange: args.values.get('on-change'),
    interval: interval ?? chosen.manifest.live?.interval ?? 60_000,
    maxDelay: parseInterval(args.values.get('restart-delay') ?? '') ?? 30_000,
  }
}

export async function run(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['redact', 'no-redact', 'watch', 'quiet'],
    values: ['env', 'manifest', 'on-change', 'interval', 'restart-delay'],
    aliases: { e: 'env', f: 'manifest', q: 'quiet' },
  })
  const command = args.rest ?? args.positionals
  if (command.length === 0) throw new UsageError('till run needs a command: till run -- <command>')
  const chosen = chooseEnv(
    deps,
    loadManifest(deps, args.values.get('manifest')),
    args.values.get('env'),
  )
  const ctx = makeContext(args, deps, chosen, command)

  const started = deps.now()
  const result = await resolveAll(ctx)
  if (!result.ok) return failedStart(ctx, result)
  announce(ctx, result, deps.now() - started)

  return supervise(ctx, result, args.flags.has('watch'))
}

/** Starts the command, gives it the signals, and waits for its end. */
async function supervise(ctx: RunContext, result: ResolveResult, watch: boolean): Promise<number> {
  const state: RunState = {
    child: start(ctx, result),
    result,
    restarting: false,
    stop: false,
    finish: () => undefined,
  }
  const handlers = SIGNALS.map(signal => [signal, () => state.child.kill(signal)] as const)
  for (const [signal, handler] of handlers) process.on(signal, handler)
  if (watch) void watchVersions(ctx, state)

  const finished = new Promise<number>(resolve => (state.finish = resolve))
  void follow(state, state.child)
  const code = await finished
  for (const [signal, handler] of handlers) process.off(signal, handler)
  return code
}

function versionsOf(result: ResolveResult): Map<string, string> {
  return new Map(result.keys.filter(k => k.version).map(k => [k.key.name, k.version!]))
}

function signalNumber(signal: NodeJS.Signals): number | undefined {
  return { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[signal as string]
}
