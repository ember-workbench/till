// Checks the site in docs/site: the parts that Pages and link previews need, the brass colours
// of the brand, the release state (Till is released), the shared header and footer, that each
// page that scripts/build-site.mjs writes is current, and that each local link resolves.
// It uses node:test only, so it runs with no install: `node --test scripts/site.test.mjs`.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  build,
  GUIDE,
  GUIDE_PAGES,
  ORIGIN,
  parse,
  REPO,
  REPO_STATES,
  SCHEMES,
} from './build-site.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const siteDir = join(root, 'docs/site')
const read = file => readFileSync(join(siteDir, file), 'utf8')

/** The published HTML pages, as paths in docs/site. The sources in _src are not published pages. */
function pages(dir = siteDir) {
  return readdirSync(dir).flatMap(name => {
    const file = join(dir, name)
    if (statSync(file).isDirectory()) return name === '_src' ? [] : pages(file)
    return name.endsWith('.html') ? [relative(siteDir, file).split(sep).join('/')] : []
  })
}

const guidePath = name => `guide/${name}.html`
const up = page => (page.includes('/') ? '../' : '')

test('the site has the landing page and one page for each guide topic', () => {
  assert.deepEqual(pages().sort(), ['index.html', ...GUIDE_PAGES.map(guidePath)].sort())
  assert.deepEqual(GUIDE_PAGES, [
    'index',
    'manifest',
    'stores',
    'rails',
    'django',
    'node',
    'edge',
    'ember',
    'sync',
    'live-updates',
    'cli',
    'security',
  ])
})

test('index.html has a title, a description and the canonical URL', () => {
  const html = read('index.html')
  assert.match(html, /<title>Till<\/title>/)
  assert.match(html, /<meta name="description" content="[^"]{50,}" \/>/)
  assert.match(html, /<link rel="canonical" href="https:\/\/ember-workbench\.dev\/till\/" \/>/)
  assert.match(html, /<meta property="og:url" content="https:\/\/ember-workbench\.dev\/till\/" \/>/)
  assert.match(html, /<meta property="og:title" content="[^"]+" \/>/)
  assert.match(html, /<meta property="og:description" content="[^"]+" \/>/)
})

test('each guide page has its own title, description and canonical URL', () => {
  const titles = new Set()
  for (const name of GUIDE_PAGES) {
    const html = read(guidePath(name))
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1]
    assert.match(title ?? '', / · Till guide$/, `${name}: the title`)
    titles.add(title)
    assert.match(
      html,
      /<meta name="description" content="[^"]{40,}" \/>/,
      `${name}: the description`,
    )
    const url = name === 'index' ? `${ORIGIN}guide/` : `${ORIGIN}guide/${name}.html`
    assert.ok(html.includes(`<link rel="canonical" href="${url}" />`), `${name}: the canonical URL`)
    assert.match(html, /<h1>[^<]+<\/h1>/, `${name}: the h1`)
  }
  assert.equal(titles.size, GUIDE_PAGES.length)
})

test('each page links the favicon, the CSS and shows the logo', () => {
  for (const page of pages()) {
    const html = read(page)
    const u = up(page)
    assert.ok(
      html.includes(`<link rel="icon" href="${u}favicon.svg" type="image/svg+xml" />`),
      page,
    )
    assert.ok(html.includes(`src="${u}logo.svg"`), page)
    // The landing look of the kit comes before site.css, and the guide look after it.
    const css = [...html.matchAll(/<link rel="stylesheet" href="([^":]+)" \/>/g)].map(m => m[1])
    assert.deepEqual(
      css.slice(0, 3),
      page === 'index.html'
        ? ['workbench-landing.css', 'site.css', 'workbench-footer.css']
        : ['../site.css', '../workbench-guide.css', '../workbench-footer.css'],
      page,
    )
  }
  for (const file of [
    'logo.svg',
    'favicon.svg',
    'site.css',
    'site.js',
    'workbench-footer.css',
    'workbench-landing.css',
    'workbench-guide.css',
  ])
    assert.ok(existsSync(join(siteDir, file)), `${file} is missing`)
})

test('each page has the share image, and the image is a 1200 x 630 PNG', () => {
  for (const page of pages()) {
    const html = read(page)
    assert.ok(
      html.includes(
        '<meta property="og:image" content="https://ember-workbench.dev/till/og-image.png" />',
      ),
      page,
    )
    assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image" />'), page)
  }
  const png = readFileSync(join(siteDir, 'og-image.png'))
  assert.equal(png.toString('latin1', 1, 4), 'PNG')
  // The IHDR chunk holds the width and the height, after the 8-byte signature and 8 bytes of chunk head.
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630])
})

test('the logo is the brass drawer front with a keyhole', () => {
  const svg = read('logo.svg')
  assert.match(svg, /<title id="t">Till<\/title>/)
  assert.match(svg, /\.a \{ stop-color: #ca8a04; \}/)
})

// The contrast ratio of WCAG 2: (L1 + 0.05) / (L2 + 0.05).
const luminance = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  const lin = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

test('the pages have the light brass of the brand, with enough contrast on the dark page', () => {
  const css = read('site.css')
  const brass = css.match(/--wb-tool:\s*(#[0-9a-f]{6});/)?.[1]
  assert.equal(brass, '#dbbc7e')
  assert.match(read('index.html'), /<div class="wb-page" style="--a: #bd8514; --at: #dbbc7e">/)
  const secret = css.match(/\.kind-secret \{\s*color: (#[0-9a-f]{6});/)?.[1]
  // The page and the raised surface of the Workbench look.
  for (const ground of ['#1b1c1e', '#232427'])
    for (const text of [brass, secret, '#b5b7bc', '#a0a3a9'])
      assert.ok(contrast(text, ground) >= 4.5, `${text} on ${ground}`)
})

test('the pages use no style of the old look', () => {
  for (const page of pages())
    assert.doesNotMatch(read(page), /picocss|family=Inter|class="(wood|eyebrow|site-nav)"/, page)
})

test('the site says that Till is released, with the version on each registry', () => {
  const html = read('index.html')
  const status = html.match(/class="status"\s*>([\s\S]*?)<\/span/)?.[1] ?? ''
  assert.match(status, /Released on npm, RubyGems and PyPI/)
  assert.match(html, /<h2 id="repo-title">What is in the repo<a class="section-link"/)
  assert.match(
    html,
    /Till is released\. The <code>@till-ts<\/code> packages on npm are at version 0\.2\.0\./,
  )
  for (const page of pages())
    assert.doesNotMatch(read(page), /not released|Preview:<\/strong>/i, page)
  // The table of parts uses the known states only.
  for (const [, state] of REPO) assert.ok(REPO_STATES.includes(state), state)
  const rows = html.match(/<span class="state state-(?:yes|no)">([^<]+)<\/span>/g) ?? []
  assert.equal(rows.length, REPO.length)
})

test('each page has the Ember Workbench header, with its search, and the footer', () => {
  for (const page of pages()) {
    const html = read(page)
    assert.equal(html.match(/<header class="wb-header">/g)?.length, 1, page)
    assert.match(html, /<nav class="wb-nav" aria-label="Site">/, page)
    assert.match(html, /<a class="wb-tool" href="[^"]+">/, page)
    for (const where of ['header', 'footer'])
      assert.ok(html.includes(`data-workbench-search="${where}"`), `${page}: the ${where} search`)
    assert.match(html, /href="https:\/\/github\.com\/ember-workbench\/till"/, page)
    assert.match(html, /<footer class="wb-footer">/, page)
    assert.match(html, /Ember Workbench<\/a>/, page)
    assert.ok(
      html.includes(`<link rel="stylesheet" href="${up(page)}workbench-footer.css" />`),
      page,
    )
    for (const sibling of ['benchdog', 'skillsaw', 'harnessed', 'joinery', 'switchyard'])
      assert.ok(
        html.includes(`href="https://ember-workbench.dev/${sibling}/"`),
        `${page}: ${sibling}`,
      )
  }
})

test('the hero has the drawing of till.yml and till check, with tags', () => {
  const html = read('index.html')
  assert.match(html, /<h1>One manifest for each secret and setting<\/h1>/)
  assert.match(html, /<a class="b1" href="guide\/">Read the guide<\/a>/)
  assert.match(html, /<a class="b2" href="#manifest-title">See a till\.yml<\/a>/)
  assert.match(html, /<code>till run -- bin\/dev<\/code>/)
  const art = html.match(/<div class="stage"[\s\S]*?(?=<main id="main">)/)?.[0] ?? ''
  assert.match(art, /^<div class="stage" role="img" aria-label="[^"]+"/)
  assert.match(art, /till check -e production/)
  assert.match(art, /Till printed no value\./)
  for (const kind of ['secret', 'server', 'public'])
    assert.match(art, new RegExp(`<span class="(?:wa|s)"[^>]*>${kind}</span>`))
  for (const tag of ['the manifest', 'a reference', 'kind'])
    assert.match(art, new RegExp(`<span class="tg [^>]*>${tag}</span>`))
})

test('the landing page has the sections of the design', () => {
  const html = read('index.html')
  for (const id of [
    'what-title',
    'how-title',
    'manifest-title',
    'code-title',
    'stores-title',
    'repo-title',
    'compare-title',
    'name-title',
    'with-title',
  ])
    assert.ok(html.includes(`id="${id}"`), id)
  assert.equal(
    html.match(/<section class="features[^"]*"[\s\S]*?<\/section>/)?.[0].match(/<article>/g)
      ?.length,
    6,
  )
  // The hosts section starts with the Works on rack: one panel for each host, and no tabs.
  // scripts/workbench-works-on.test.mjs checks the rack.
  assert.doesNotMatch(html, /role="tab"/)
  for (const host of ['rails', 'django', 'node', 'nextjs', 'edge', 'vite'])
    assert.ok(html.includes(`<section class="wo-panel" id="servers-${host}"`), host)
  for (const [scheme] of SCHEMES) assert.ok(html.includes(`<code class="scheme">${scheme}`), scheme)
  // The example till.yml of the one-pager.
  for (const key of [
    'DATABASE_URL',
    'STRIPE_SECRET_KEY',
    'STRIPE_PUBLISHABLE_KEY',
    'CHECKOUT_MODE',
    'WEB_CONCURRENCY',
  ])
    assert.match(html, new RegExp(`  ${key}:\\n    kind:`), key)
  assert.match(html, /vercel-web:\n {4}type: vercel/)
  assert.match(html, /\nlive: /)
  assert.match(html, /A till is the small drawer of a tool chest/)
})

test('each section heading of the landing page has a "#" link to its section', () => {
  const html = read('index.html')
  const headings = [...html.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g)]
  assert.equal(headings.length, 9)
  for (const [, id, inner] of headings) {
    const text = inner.replace(/<a class="section-link"[\s\S]*$/, '').trim()
    assert.ok(
      inner.endsWith(`<a class="section-link" href="#${id}" aria-label="Link to “${text}”">#</a>`),
      id,
    )
  }
  assert.match(read('site.css'), /h2:hover > \.section-link/)
})

test('each page that build-site.mjs writes is current, and two builds give the same bytes', () => {
  const first = build(root)
  const second = build(root)
  assert.deepEqual([...first.keys()], [...second.keys()])
  for (const [name, text] of first) {
    assert.equal(text, second.get(name), `${name} differs between two builds`)
    const file = join(siteDir, name)
    assert.ok(existsSync(file), `docs/site/${name} is missing: run node scripts/build-site.mjs`)
    assert.ok(
      readFileSync(file, 'utf8') === text,
      `docs/site/${name} is not current: run node scripts/build-site.mjs`,
    )
  }
  for (const part of ['footer', 'landing', 'guide'])
    assert.equal(
      first.get(`workbench-${part}.css`),
      readFileSync(join(root, `scripts/workbench-footer/${part}.css`), 'utf8'),
    )
})

test('the guide menu lists each page in its group, and marks the current page', () => {
  assert.deepEqual(
    GUIDE.map(([group]) => group),
    ['Start', 'Hosts', 'Operate', 'Reference'],
  )
  for (const name of GUIDE_PAGES) {
    const html = read(guidePath(name))
    const menu = html.match(/<nav class="guide-nav" aria-label="Guide">[\s\S]*?<\/nav>/)?.[0] ?? ''
    assert.equal(menu.match(/<li><a /g)?.length, GUIDE_PAGES.length, name)
    const current = menu.match(/<a href="([^"]+)" aria-current="page">/)?.[1]
    assert.equal(current, name === 'index' ? './' : `${name}.html`, name)
  }
})

test('a source needs its header, and an unknown directive stops the build', () => {
  assert.throws(() => parse('<p>No header</p>\n', 'x.html'), /starts with a comment/)
  assert.throws(() => parse('<!--\ntitle: A\n-->\n<p></p>\n', 'x.html'), /no description/)
  const page = parse('<!--\ntitle: A\ndescription: B\nnav: C\n-->\n<p>D</p>\n')
  assert.deepEqual(page, { title: 'A', description: 'B', nav: 'C', body: '<p>D</p>\n' })
})

// The attributes of the real tags of a page. Text in <pre> is escaped, so `&lt;script id="…"`
// in a code sample is not a tag.
const attributes = (html, name) =>
  [...html.matchAll(/<[a-zA-Z][^>]*>/g)].flatMap(([tag]) =>
    [...tag.matchAll(new RegExp(`\\s(${name})="([^"]*)"`, 'g'))].map(m => [m[1], m[2]]),
  )

test('every local link and asset resolves inside docs/site', () => {
  const ids = page => {
    const all = attributes(read(page), 'id').map(([, id]) => id)
    assert.equal(new Set(all).size, all.length, `${page} has a duplicate id`)
    return new Set(all)
  }
  for (const page of pages()) {
    const html = read(page)
    ids(page)
    for (const [attr, ref] of attributes(html, 'href|src')) {
      if (/^(https?:|mailto:|data:)/.test(ref)) continue
      const [path, hash] = ref.split('#')
      let target = page
      if (path) {
        let file = resolve(dirname(join(siteDir, page)), path)
        assert.ok(
          file.startsWith(siteDir + sep) || file === siteDir,
          `${page}: ${attr}="${ref}" is outside docs/site`,
        )
        if (path.endsWith('/') || (existsSync(file) && statSync(file).isDirectory()))
          file = join(file, 'index.html')
        assert.ok(existsSync(file), `${page}: ${attr}="${ref}" does not resolve`)
        target = relative(siteDir, file).split(sep).join('/')
      }
      if (hash && target.endsWith('.html'))
        assert.ok(ids(target).has(hash), `${page}: ${attr}="${ref}" has no target #${hash}`)
    }
  }
})

test('robots.txt and sitemap.xml use the ember-workbench.dev/till/ URLs', () => {
  const robots = read('robots.txt')
  assert.match(robots, /^Sitemap: https:\/\/ember-workbench\.dev\/till\/sitemap\.xml$/m)
  const sitemap = read('sitemap.xml')
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1])
  assert.deepEqual(locs, [
    ORIGIN,
    ...GUIDE_PAGES.map(n => (n === 'index' ? `${ORIGIN}guide/` : `${ORIGIN}guide/${n}.html`)),
  ])
})

test('workbench-footer.json renders the footer from the build, with no targets', () => {
  const config = JSON.parse(readFileSync(join(root, 'workbench-footer.json'), 'utf8'))
  assert.deepEqual(config.targets, [])
  assert.equal(config.name, 'Till')
  assert.equal(config.header, true)
  assert.deepEqual(config.links, [
    ['Guide', 'guide/'],
    ['GitHub', 'https://github.com/ember-workbench/till'],
    ['Contributing', 'https://github.com/ember-workbench/till/blob/main/CONTRIBUTING.md'],
  ])
  const family = JSON.parse(
    readFileSync(join(root, 'scripts/workbench-footer/family.json'), 'utf8'),
  )
  // Till joins family.json with a later kit. Until then the slug is null, with a local logo.
  if (!family.tools.some(t => t.slug === 'till')) assert.equal(config.slug, null)
})

test('the Pages build copies the site and knowledge base without compiling packages', () => {
  const yml = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8')
  assert.match(yml, /build: pnpm build:pages/)
  assert.match(yml, /directory: _site/)
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(scripts['build:pages'], 'bash scripts/build-pages.sh')
  const build = readFileSync(join(root, 'scripts/build-pages.sh'), 'utf8')
  assert.match(build, /cp -R docs\/site\/\. _site\//)
  assert.match(build, /cp -R docs\/index\.html docs\/one-pagers docs\/adr _site\/docs\//)
  assert.doesNotMatch(build, /pnpm build|node scripts\/build-site\.mjs/)
})
