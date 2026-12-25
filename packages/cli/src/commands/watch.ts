// `till watch [-e ENV] [--once] [--listen PORT]`: the watcher of live updates (ADR-0002). It
// reads versions at the interval of `live`, and at once when a store event arrives on the
// listen port (EventBridge API destinations, Pub/Sub push, Event Grid webhooks).
import type { IncomingMessage } from 'node:http'
import { createServer } from 'node:http'

import { createPublisher, createWatcher } from '@till-ts/dovetail'

import type { Chosen, Deps, Parsed } from '../context.js'
import {
  UsageError,
  chooseEnv,
  loadManifest,
  parseArgs,
  parseInterval,
  readToken,
  style,
} from '../context.js'
import { syncTarget } from './sync.js'

type Watcher = ReturnType<typeof createWatcher>

type Reply = { status: 200; json: string } | { status: 204 }

interface GridEvent {
  eventType?: string
  data?: { validationCode?: string }
}

/** The answer to the body of a store event. Event Grid sends a validation event first. */
export function eventReply(body: string): Reply {
  try {
    const events = JSON.parse(body || '[]') as GridEvent[]
    const validation =
      Array.isArray(events) &&
      events.find(e => e.eventType === 'Microsoft.EventGrid.SubscriptionValidationEvent')
    if (validation)
      return {
        status: 200,
        json: JSON.stringify({ validationResponse: validation.data?.validationCode }),
      }
  } catch {
    // Not JSON: an event all the same.
  }
  return { status: 204 }
}

/** The largest body of a store event. The body of a real event is a few kilobytes. */
const MAX_BODY = 1024 * 1024

/** The body of a request, or `undefined` when it is too large. */
function readBody(request: IncomingMessage, done: (body: string | undefined) => void): void {
  let body = ''
  request.on('data', chunk => {
    if (body.length <= MAX_BODY) body += chunk
  })
  request.on('end', () => done(body.length <= MAX_BODY ? body : undefined))
}

/** The wait between two polls. An event that comes during a poll ends the next wait at once. */
export function createAlarm() {
  let rung = false
  let wake: (() => void) | undefined
  return {
    ring() {
      rung = true
      wake?.()
    },
    async wait(sleep: () => Promise<void>): Promise<void> {
      if (!rung) await Promise.race([sleep(), new Promise<void>(resolve => (wake = resolve))])
      rung = false
    },
  }
}

/** Listens for store events. Each event that is not a validation calls `wake`. */
function listenForEvents(port: string, wake: () => void): void {
  const server = createServer((request, response) => {
    readBody(request, body => {
      if (body === undefined) {
        response.writeHead(413).end()
        return
      }
      const reply = eventReply(body)
      if (reply.status === 200) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(reply.json)
        return
      }
      response.writeHead(204).end()
      wake()
    })
  })
  server.listen(Number(port))
}

/** The watcher, with the publisher of the live section (none for `--dry-run`). */
async function makeWatcher(deps: Deps, chosen: Chosen, dryRun: boolean) {
  const say = (line: string) => deps.stdout.write(`${line}\n`)
  const live = chosen.manifest.live
  const s = style(deps.stdout, deps.env)
  const token = live?.token ? await readToken(deps, chosen, live.token, 'live.token') : undefined
  const publisher = live && !dryRun ? createPublisher(live, token, deps.fetch) : undefined
  return createWatcher({
    manifest: chosen.manifest,
    environment: chosen.environment,
    providers: deps.providers,
    context: chosen.context,
    ...(publisher ? { publisher } : {}),
    async onChange(changes) {
      for (const c of changes) say(`  ${s.ok} ${c.key} (${c.kind}) ${c.from ?? '—'} → ${c.to}`)
      for (const target of live?.syncOnChange ?? [])
        await syncTarget(deps, chosen, target, { plan: false, prune: false })
    },
  })
}

function banner(chosen: Chosen): string {
  const { live } = chosen.manifest
  const publish = live ? `${live.publish} ${live.url}` : 'dry run'
  return `till watch · ${chosen.environment.name} · ${publish} · versions only, no secret value is read`
}

/** A poll that prints the error of a failed poll. It gives false then, and the watcher goes on. */
function pollWith(deps: Deps, watcher: Watcher) {
  const s = style(deps.stdout, deps.env)
  return async () => {
    try {
      await watcher.poll()
      return true
    } catch (error) {
      deps.stderr.write(`  ${s.bad} ${(error as Error).name}: ${(error as Error).message}\n`)
      return false
    }
  }
}

function firstPollLine(deps: Deps, watcher: Watcher, dryRun: boolean): string {
  const s = style(deps.stdout, deps.env)
  const what = dryRun ? 'Dry run: nothing sent.' : 'Public config sent.'
  return `  ${s.ok} ${watcher.versions().size} versions read. ${what}`
}

/** The interval of the option, else of the live section, else one minute. */
const intervalOf = (args: Parsed, chosen: Chosen): number =>
  parseInterval(args.values.get('interval') ?? '') ?? chosen.manifest.live?.interval ?? 60_000

export async function watch(argv: string[], deps: Deps): Promise<number> {
  const args = parseArgs(argv, {
    flags: ['once', 'dry-run'],
    values: ['env', 'manifest', 'listen', 'interval'],
    aliases: { e: 'env', f: 'manifest' },
  })
  const chosen = chooseEnv(
    deps,
    loadManifest(deps, args.values.get('manifest')),
    args.values.get('env'),
  )
  if (!chosen.manifest.live && !args.flags.has('dry-run'))
    throw new UsageError(
      'till.yml has no live section. Add one, or use --dry-run to see the changes only.',
      1,
    )
  const say = (line: string) => deps.stdout.write(`${line}\n`)
  const watcher = await makeWatcher(deps, chosen, args.flags.has('dry-run'))

  say(banner(chosen))
  const poll = pollWith(deps, watcher)
  const sent = await poll()
  if (sent) say(firstPollLine(deps, watcher, args.flags.has('dry-run')))
  if (args.flags.has('once')) return sent ? 0 : 1

  const interval = intervalOf(args, chosen)
  const alarm = createAlarm()
  const port = args.values.get('listen')
  if (port) {
    listenForEvents(port, alarm.ring)
    say(`  listen on :${port} for store events`)
  }
  return pollForever(poll, () => alarm.wait(() => deps.sleep(interval)))
}

async function pollForever(
  poll: () => Promise<unknown>,
  wait: () => Promise<void>,
): Promise<never> {
  for (;;) {
    await wait()
    await poll()
  }
}
