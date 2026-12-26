// The Scribe palette of the site: the search index, and the palette on each page.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { GUIDE_PAGES } from './build-site.mjs'
import { SITE, indexOf, pagesOf } from './scribe-palette/index.mjs'

test('the search index has the headings of the guide', () => {
  const guide = indexOf().filter(entry => entry.url.startsWith('guide/'))
  const urls = guide.map(entry => entry.url)
  for (const url of [
    'guide/#install',
    'guide/manifest.html#environments',
    'guide/manifest.html#kinds',
  ])
    assert.ok(urls.includes(url), `no entry for ${url}`)
  assert.equal(guide.find(entry => entry.url === 'guide/#install').title, 'Install')
})

test('the index has each published page, and not the sources in _src', () => {
  const urls = pagesOf().map(page => page.url)
  const guide = GUIDE_PAGES.map(name => (name === 'index' ? 'guide/' : `guide/${name}.html`))
  assert.deepEqual(urls.sort(), ['./', ...guide].sort())
})

test('each page loads the palette and has one target', () => {
  for (const file of ['palette.js', 'palette.css'])
    assert.ok(existsSync(join(SITE, 'vendor/scribe-palette', file)), `no vendor/${file}`)
  for (const { url, html } of pagesOf()) {
    assert.equal(html.match(/data-scribe-palette\b/g)?.length, 1, url)
    assert.match(html, /data-label="Search the guide"/, url)
    assert.match(html, /href="(\.\.\/)?vendor\/scribe-palette\/palette\.css"/, url)
    assert.match(
      html,
      /<script type="module" src="(\.\.\/)?vendor\/scribe-palette\/palette\.js"><\/script>/,
      url,
    )
  }
})

test('no title of the search index has the "#" of a section link', () => {
  for (const entry of indexOf()) assert.doesNotMatch(entry.title, /#$/, entry.url)
})
