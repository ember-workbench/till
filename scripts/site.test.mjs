// Checks the site in docs/site: the parts that Pages and link previews need, the brass colours
// of the brand, the release state (Till is not released), the shared nav and footer, that each
// page that scripts/build-site.mjs writes is current, and that each local link resolves.
// It uses node:test only, so it runs with no install: `node --test scripts/site.test.mjs`.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

import {
  anchorHeadings,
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
    assert.match(
      html,
      /href="https:\/\/cdn\.jsdelivr\.net\/npm\/@picocss\/pico@2\.0\.6\/css\/pico\.min\.css"/,
    )
    assert.ok(html.includes(`<link rel="stylesheet" href="${u}site.css" />`), page)
  }
  for (const file of ['logo.svg', 'favicon.svg', 'site.css', 'site.js', 'workbench-footer.css'])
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

test('site.css has the brass accent for the light and dark themes, with enough contrast', () => {
  const css = read('site.css')
  const token = name => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`))?.[1]
  assert.equal(token('brand-brass'), '#a16207')
  assert.equal(token('brand-brass-dark'), '#854d0e')
  assert.equal(token('brand-brass-light'), '#facc15')
  assert.equal(token('brand-brass-lighter'), '#fde68a')
  assert.match(
    css,
    /:root:not\(\[data-theme='dark'\]\),\s*\[data-theme='light'\] \{\s*--pico-primary: var\(--brand-brass\);/,
  )
  assert.match(css, /prefers-color-scheme: dark[\s\S]*?--pico-primary: var\(--brand-brass-light\);/)
  assert.match(css, /\.hero-band \{[^}]*--pico-primary: var\(--brand-brass-light\);/)
  // Primary text and the primary button on white; the light tint on Pico's dark background and
  // on the hero band; the dark text of the hero button on the light tint.
  assert.ok(contrast('#a16207', '#ffffff') >= 4.5)
  assert.ok(contrast('#854d0e', '#ffffff') >= 4.5)
  assert.ok(contrast('#facc15', '#13171f') >= 4.5)
  assert.ok(contrast('#facc15', '#0b0b14') >= 4.5)
  assert.ok(contrast(token('brand-brass-ink'), '#facc15') >= 4.5)
})

test('site.css keeps the shared nav bar and wood grain of the Workbench sites', () => {
  const css = read('site.css')
  assert.match(css, /body \.site-nav \{\s*background: #0b0b14;/)
  assert.match(css, /body \.site-nav > \.container \{\s*min-height: 56px;/)
  assert.match(
    css,
    /\.hero-band > \.wood \{[\s\S]*?baseFrequency%3D'0\.0006%200\.009'[\s\S]*?opacity: 0\.12;\s*\}/,
  )
  assert.match(css, /\.hero-band\s*\{[^}]*background-color:\s*#0b0b14/)
  assert.match(css, /\.hero-band::before\s*\{[^}]*background-size:\s*48px 48px/)
})

test('the site says that Till is not released, and names no registry as a source', () => {
  const html = read('index.html')
  const status = html.match(/class="status"\s*>([\s\S]*?)<\/span/)?.[1] ?? ''
  assert.match(status, /Not released yet/)
  assert.match(html, /<h2 id="repo-title">What is in the repo<\/h2>/)
  assert.match(html, /Nothing is on npm, RubyGems or PyPI yet\./)
  for (const page of pages()) {
    const text = read(page)
    assert.doesNotMatch(
      text,
      /\bOn (npm|RubyGems|PyPI)\b|Released:|npmjs\.com|rubygems\.org\/gems|pypi\.org\/project/,
      page,
    )
  }
  for (const name of GUIDE_PAGES) {
    const found =
      read(guidePath(name)).match(/Preview:<\/strong> Till is not released yet\./g) ?? []
    assert.equal(found.length, 1, `${name}: one preview note`)
  }
  // The table of parts uses the known states only.
  for (const [, state] of REPO) assert.ok(REPO_STATES.includes(state), state)
  const rows = html.match(/<span class="state state-(?:yes|no)">([^<]+)<\/span>/g) ?? []
  assert.equal(rows.length, REPO.length)
})

test('each page has the sibling nav and the Ember Workbench footer', () => {
  for (const page of pages()) {
    const html = read(page)
    assert.match(html, /<nav class="site-nav" aria-label="Site">/, page)
    assert.match(html, /<li class="brand">/, page)
    assert.match(html, /href="https:\/\/github\.com\/joegaudet\/till"/, page)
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

test('the hero is the dark band of the siblings, with a drawing of till check', () => {
  const html = read('index.html')
  assert.match(html, /<header class="hero-band">\s*<div class="wood" aria-hidden="true"><\/div>/)
  assert.match(html, /<h1>[^<]*<span class="gradient-text">[^<]+<\/span>\.<\/h1>/)
  assert.match(html, /<p class="eyebrow">/)
  assert.match(html, /<a href="guide\/" role="button">Read the guide<\/a>/)
  assert.match(html, /role="button" class="ghost"/)
  assert.match(html, /<div class="install">/)
  const art = html.match(/<figure\s+class="hero-art"[\s\S]*?<\/figure>/)?.[0] ?? ''
  assert.match(art, /aria-label="[^"]+"/)
  assert.match(art, /till check -e production/)
  assert.match(art, /<figcaption>[\s\S]+<\/figcaption>/)
  for (const kind of ['secret', 'server', 'public'])
    assert.match(art, new RegExp(`<span class="kind kind-${kind}">${kind}</span>`))
})

test('the landing page has the sections of the design', () => {
  const html = read('index.html')
  for (const id of [
    'how-title',
    'manifest-title',
    'code-title',
    'stores-title',
    'repo-title',
    'compare-title',
    'name-title',
  ])
    assert.ok(html.includes(`id="${id}"`), id)
  assert.equal(
    html.match(/<section class="features[^"]*"[\s\S]*?<\/section>/)?.[0].match(/<article>/g)
      ?.length,
    6,
  )
  for (const host of ['Rails', 'Django', 'Node', 'Ember', 'Workers'])
    assert.match(html, new RegExp(`role="tab"[^>]*>${host}</button>`), host)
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
  assert.equal(
    first.get('workbench-footer.css'),
    readFileSync(join(root, 'scripts/workbench-footer/footer.css'), 'utf8'),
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
  assert.deepEqual(config.links, [
    ['Guide', 'guide/'],
    ['GitHub', 'https://github.com/joegaudet/till'],
    ['Contributing', 'https://github.com/joegaudet/till/blob/main/CONTRIBUTING.md'],
  ])
  const family = JSON.parse(
    readFileSync(join(root, 'scripts/workbench-footer/family.json'), 'utf8'),
  )
  // Till joins family.json with a later kit. Until then the slug is null, with a local logo.
  if (!family.tools.some(t => t.slug === 'till')) assert.equal(config.slug, null)
})

test('the Pages workflow uploads docs/site and the knowledge base, with no build step', () => {
  const yml = readFileSync(join(root, '.github/workflows/pages.yml'), 'utf8')
  assert.match(yml, /cp -R docs\/site\/\. _site\//)
  // tracker.pagesUrl of .skillsaw/config.json: the Workbench knowledge base links to these pages.
  assert.match(yml, /cp -R docs\/index\.html docs\/one-pagers docs\/adr _site\/docs\//)
  assert.match(yml, /uses: actions\/upload-pages-artifact@v\d+\n\s+with:\n\s+path: _site\n/)
  assert.match(yml, /uses: actions\/deploy-pages@v\d+/)
  assert.doesNotMatch(yml, /pnpm|npm (ci|install)|run: node scripts\/build-site\.mjs\s*$/m)
})

test('anchorHeadings makes the text of each h2 and h3 a link to the heading, and keeps the ids', () => {
  assert.equal(
    anchorHeadings('<h2 id="install">Install</h2>\n<h3>With <code>npm</code>, for you</h3>'),
    '<h2 id="install"><a class="anchor" href="#install">Install</a></h2>\n' +
      '<h3 id="with-npm-for-you"><a class="anchor" href="#with-npm-for-you">With <code>npm</code>, for you</a></h3>',
  )
  assert.equal(
    anchorHeadings('<h3>Why</h3><p id="why">x</p><h3>Why</h3>'),
    '<h3 id="why-2"><a class="anchor" href="#why-2">Why</a></h3><p id="why">x</p>' +
      '<h3 id="why-3"><a class="anchor" href="#why-3">Why</a></h3>',
  )
  const other = '<h1>Start</h1><h4>Note</h4>'
  assert.equal(anchorHeadings(other), other)
})

test('each h2 and h3 of a guide page has an id and a link to it (BRAND.md section 12)', () => {
  for (const name of GUIDE_PAGES) {
    const main = /<main[\s\S]*?<\/main>/.exec(read(guidePath(name)))[0]
    for (const [h] of main.matchAll(/<h[23]\b[\s\S]*?<\/h[23]>/g))
      assert.match(h, /^<h[23] id="([^"]+)"><a class="anchor" href="#\1">/, `${name}: ${h}`)
  }
})

test('site.js puts a copy button on each code block of a guide page (BRAND.md section 12)', () => {
  const element = () => ({
    children: [],
    append(child) {
      this.children.push(child)
    },
  })
  const pres = [element(), element()]
  let ready
  const document = {
    addEventListener: (type, fn) => type === 'DOMContentLoaded' && (ready = fn),
    querySelectorAll: selector => (selector === '.doc pre' ? pres : []),
    createElement: tag => ({ ...element(), tag, addEventListener() {} }),
  }
  runInNewContext(read('site.js'), { document })
  ready()
  for (const pre of pres) {
    assert.equal(pre.children.length, 1)
    const [button] = pre.children
    assert.equal(button.tag, 'button')
    assert.equal(button.type, 'button')
    assert.equal(button.className, 'copy')
    assert.equal(button.textContent, 'Copy')
  }
})
