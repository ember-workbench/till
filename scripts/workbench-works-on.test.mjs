// The landing page shows the shared Ember Workbench "Works on" rack at the top of #servers: a gem
// for each host and each store that a package of the repo plugs into. Its source is
// workbench-works-on.json. scripts/build-site.mjs writes the rack with the copy of the kit in
// scripts/workbench-works-on/ (do not edit it), so the settings have no targets.
// After a release, run `node scripts/workbench-works-on/works-on.mjs --registries`, then
// `node scripts/build-site.mjs`.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const KIT = new URL('./workbench-works-on/works-on.mjs', import.meta.url)
const SETTINGS = join(ROOT, 'workbench-works-on.json')
const read = path => readFileSync(join(ROOT, path), 'utf8')

test('the copy of the kit has no hand edit, and each entry names a package folder', async () => {
  assert.ok(existsSync(SETTINGS), 'workbench-works-on.json is missing')
  assert.ok(existsSync(KIT), 'scripts/workbench-works-on/ is missing')
  const { check } = await import(KIT.href)
  assert.deepEqual(check(ROOT), [])
})

test('the rack has each host package and each store package of the repo', () => {
  const config = JSON.parse(readFileSync(SETTINGS, 'utf8'))
  // scripts/build-site.mjs writes the rack, so the kit writes no page.
  assert.deepEqual(config.targets, [])
  const paths = config.shelves.flatMap(shelf => shelf.entries.map(entry => entry.path)).sort()
  assert.deepEqual(paths, [
    'packages/1password',
    'packages/aws',
    'packages/azure',
    'packages/edge',
    'packages/gcp',
    'packages/next',
    'packages/node',
    'packages/vault',
    'packages/vite',
    'python/till-django',
    'ruby/till-rails',
  ])
})

test('no snippet of the rack holds a secret value', () => {
  // spec/THREAT-MODEL.md: no output holds a secret value. A snippet shows references and names.
  const config = JSON.parse(readFileSync(SETTINGS, 'utf8'))
  for (const entry of config.shelves.flatMap(shelf => shelf.entries)) {
    const code = entry.snippet?.code ?? ''
    assert.doesNotMatch(code, /\b[spr]k_(live|test)_/, entry.host)
    // A token: 24 letters and digits or more, with a digit, a capital and a small letter.
    const token =
      /(?<![A-Za-z0-9])(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{24,}(?![A-Za-z0-9])/
    assert.doesNotMatch(code, token, `${entry.host}: a token`)
  }
})

test('the built landing page has the current rack at the top of #servers', async () => {
  const { END, START, readConfig, readHosts, renderRack } = await import(KIT.href)
  const { build } = await import('./build-site.mjs')
  const out = build(ROOT)
  // The files in docs/site are the files that the build writes now.
  for (const name of ['index.html', 'workbench-works-on.css', 'workbench-works-on.js']) {
    assert.ok(out.has(name), `the build does not write ${name}`)
    const file = join(ROOT, 'docs/site', name)
    assert.ok(existsSync(file), `docs/site/${name} is missing: run node scripts/build-site.mjs`)
    assert.ok(
      readFileSync(file, 'utf8') === out.get(name),
      `docs/site/${name} is not current: run node scripts/build-site.mjs`,
    )
  }
  assert.equal(out.get('workbench-works-on.css'), read('scripts/workbench-works-on/rack.css'))
  assert.equal(out.get('workbench-works-on.js'), read('scripts/workbench-works-on/rack.js'))

  const html = out.get('index.html')
  const rack = renderRack(readConfig(ROOT), readHosts(ROOT))
  assert.ok(
    html.includes(`${START}\n<!-- prettier-ignore -->\n${rack}\n`),
    'the rack is not between the markers',
  )
  assert.equal(html.split(START).length, 2, 'the page has one rack')
  assert.ok(html.includes(END))
  assert.ok(html.includes('<link rel="stylesheet" href="workbench-works-on.css" />'))
  assert.ok(html.includes('<script src="workbench-works-on.js" defer></script>'))

  // The section starts with the heading and the lead. The rack comes next.
  const at = html.indexOf('<section id="servers"')
  assert.ok(at >= 0, 'the page has no <section id="servers">')
  const top = html.slice(at, html.indexOf(START))
  assert.match(
    top,
    /<h2 id="code-title">Packages for Rails, Django, Node, Next\.js, edge runtimes and Vite</,
  )
  assert.doesNotMatch(top, /<pre|role="tab"/)

  // Only the landing page loads the rack.
  for (const [name, text] of out)
    if (name.startsWith('guide/')) assert.doesNotMatch(text, /workbench-works-on/, name)
})
