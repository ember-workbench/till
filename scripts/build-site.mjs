// Builds the pages of the Till site from their sources.
//
//   node scripts/build-site.mjs           write the pages
//   node scripts/build-site.mjs --check   exit 1 when a page in docs/site is not current
//
// Sources:  docs/site/_src/index.html     the landing page: the hero and the sections
//           docs/site/_src/guide/*.html   the text of each guide page
//           workbench-footer.json         the settings of the Ember Workbench footer
//           workbench-works-on.json       the settings of the Works on rack
// Output:   docs/site/index.html, docs/site/guide/*.html, docs/site/sitemap.xml,
//           docs/site/workbench-footer.css (a copy of scripts/workbench-footer/footer.css), and
//           docs/site/workbench-works-on.css and .js (copies of rack.css and rack.js of the kit)
//
// A source starts with one comment of `key: value` lines: `title`, `description`, `nav` (the
// name in the guide menu) and, on the landing page, `og-title` and `og-description`. A source
// can use `<!--@name-->` directives (see DIRECTIVES).
//
// This script writes each page, so the layout (the head, the nav, the guide menu and the footer)
// is the same on each page. The output is committed, because GitHub Pages publishes docs/site
// with no build step. Two runs give the same bytes.
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { renderFooter } from './workbench-footer/footer.mjs'
import {
  START as RACK_START,
  readConfig as readRackConfig,
  readHosts,
  renderRack,
  stampPage,
} from './workbench-works-on/works-on.mjs'

export const ORIGIN = 'https://ember-workbench.dev/till/'
const GITHUB = 'https://github.com/ember-workbench/till'
const PICO = 'https://cdn.jsdelivr.net/npm/@picocss/pico@2.0.6/css/pico.min.css'
const FONTS = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;700;800&display=swap'

// The guide, in reading order. A group is one heading of the side menu.
export const GUIDE = [
  ['Start', ['index', 'manifest', 'stores']],
  ['Hosts', ['rails', 'django', 'node', 'edge', 'ember']],
  ['Operate', ['sync', 'live-updates']],
  ['Reference', ['cli', 'security']],
]
export const GUIDE_PAGES = GUIDE.flatMap(([, names]) => names)

const esc = text =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

// The six reference schemes. Any other string in till.yml is a literal value.
export const SCHEMES = [
  ['op://', '1Password', 'op://<vault>/<item>/[<section>/]<field>'],
  ['aws-sm://', 'AWS Secrets Manager', 'aws-sm://<secret-id>[#<json-key>][@<stage>]'],
  ['aws-ssm://', 'AWS SSM Parameter Store', 'aws-ssm:///<parameter-name>'],
  ['vault://', 'HashiCorp Vault and OpenBao (KV version 2)', 'vault://<mount>/<path>#<key>'],
  ['gcp-sm://', 'GCP Secret Manager', 'gcp-sm://<project>/<secret>[@<version>]'],
  ['azure-kv://', 'Azure Key Vault', 'azure-kv://<vault-name>/<secret>[@<version>]'],
]

// The state of each part, for the table "What is in the repo" on the landing page. "In the repo"
// means that the code is in the repo, not that it is released or done.
// Change a state when a part lands.
export const REPO_STATES = ['In the repo', 'Planned']
export const REPO = [
  ['The design: the one-pager and ADR-0001 to ADR-0003', 'In the repo'],
  [
    'The spec: the manifest format, the references, the kinds, the types and the shared vectors',
    'In the repo',
  ],
  [
    '<code>@till-ts/core</code>: the manifest, the references, the typed values and the code that <code>till gen</code> writes',
    'In the repo',
  ],
  [
    '<code>@till-ts/cli</code>: <code>init</code>, <code>run</code>, <code>check</code>, <code>status</code>, <code>get</code>, <code>gen</code>, <code>scan</code>, <code>sync</code>, <code>doctor</code> and <code>watch</code>',
    'In the repo',
  ],
  [
    'The stores: <code>@till-ts/1password</code>, <code>@till-ts/aws</code>, <code>@till-ts/vault</code> (Vault and OpenBao), <code>@till-ts/gcp</code> and <code>@till-ts/azure</code>',
    'In the repo',
  ],
  [
    '<code>till sync</code> to Vercel, Netlify, Heroku, Render, Fly, GitHub Actions and Cloudflare',
    'In the repo',
  ],
  [
    'Live updates through Dovetail: <code>@till-ts/dovetail</code> and <code>till watch</code>',
    'In the repo',
  ],
  ['The gems <code>till</code> and <code>till-rails</code>', 'In the repo'],
  ['The Python packages <code>till-core</code> and <code>till-django</code>', 'In the repo'],
  ['<code>@till-ts/node</code> and <code>@till-ts/next</code>', 'In the repo'],
  ['<code>@till-ts/edge</code> for Cloudflare Workers, Vercel Edge and Deno Deploy', 'In the repo'],
  [
    '<code>@till-ts/vite</code> and <code>@till-ts/ember</code>: bake, inject and the three guards',
    'In the repo',
  ],
  ['This site and the guide', 'In the repo'],
  ['The first release to npm, RubyGems and PyPI', 'Planned'],
  ['1.0: version 1 of <code>till.yml</code> becomes stable', 'Planned'],
]

// `<!--@name-->` in a source becomes the output of DIRECTIVES[name].
const DIRECTIVES = {
  // The table "What is in the repo". The part names are HTML.
  repo: () => {
    for (const [part, state] of REPO)
      if (!REPO_STATES.includes(state))
        throw new Error(`REPO: "${state}" for "${part}" is not a state`)
    const cls = state => (state === 'In the repo' ? 'state state-yes' : 'state state-no')
    return `<div class="overflow-auto">
          <table class="repo">
            <thead>
              <tr>
                <th scope="col">Part</th>
                <th scope="col">State</th>
              </tr>
            </thead>
            <tbody>
${REPO.map(([part, state]) => `              <tr>\n                <td>${part}</td>\n                <td><span class="${cls(state)}">${esc(state)}</span></td>\n              </tr>`).join('\n')}
            </tbody>
          </table>
        </div>`
  },
  // The table of the reference forms, on the manifest page and the stores page.
  references: () => `<div class="overflow-auto">
<table>
<thead>
<tr><th scope="col">Scheme</th><th scope="col">Store</th><th scope="col">Form</th></tr>
</thead>
<tbody>
${SCHEMES.map(([scheme, store, form]) => `<tr><td><code>${esc(scheme)}</code></td><td>${esc(store)}</td><td><code>${esc(form)}</code></td></tr>`).join('\n')}
</tbody>
</table>
</div>`,
}

function expand(body, file) {
  return body.replace(/<!--@([\w-]+)-->/g, (all, name) => {
    if (!DIRECTIVES[name]) throw new Error(`${file}: unknown directive ${all}`)
    return DIRECTIVES[name]()
  })
}

/** A source: one comment with `key: value` lines, then the HTML of the page. */
export function parse(source, file = 'source') {
  const match = /^<!--\n([\s\S]*?)\n-->\n([\s\S]*)$/.exec(source)
  if (!match) throw new Error(`${file}: a source starts with a comment of key: value lines`)
  const page = { body: match[2] }
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(': ')
    if (at < 0) throw new Error(`${file}: "${line}" is not a key: value line`)
    page[line.slice(0, at).trim()] = line.slice(at + 2).trim()
  }
  for (const key of ['title', 'description'])
    if (!page[key]) throw new Error(`${file}: the header has no ${key}`)
  return page
}

function head(page, up) {
  const url = ORIGIN + page.url
  const title = page.guide ? `${page.title} · Till guide` : page.title
  const ogTitle = page['og-title'] ?? title
  const ogDescription = page['og-description'] ?? page.description
  return `<!doctype html>
<html lang="en">
  <head>
    <script>if (location.hostname === 'joegaudet.com') location.replace('https://ember-workbench.dev/till' + location.pathname.slice(5) + location.search + location.hash)</script>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(page.description)}" />
    <link rel="canonical" href="${url}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Till" />
    <meta property="og:title" content="${esc(ogTitle)}" />
    <meta property="og:description" content="${esc(ogDescription)}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${ORIGIN}og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Till: one manifest for each secret and setting." />
    <meta name="twitter:card" content="summary_large_image" />
    <link rel="stylesheet" href="${PICO}" />
    <link rel="preconnect" href="https://cdn.jsdelivr.net" crossorigin />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link rel="stylesheet" href="${FONTS}" />
    <link rel="stylesheet" href="${up}site.css" />
    <link rel="icon" href="${up}favicon.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${up}workbench-footer.css" />${page.rack ? `\n    <link rel="stylesheet" href="${up}workbench-works-on.css" />` : ''}
    <script src="${up}site.js" defer></script>${page.rack ? `\n    <script src="${up}workbench-works-on.js" defer></script>` : ''}
    <link rel="stylesheet" href="${up}vendor/scribe-palette/palette.css" />
    <script type="module" src="${up}vendor/scribe-palette/palette.js"></script>
  </head>`
}

function nav(up, guide) {
  const current = guide ? ' aria-current="page"' : ''
  return `    <a class="skip" href="#main">Skip to the content</a>
    <nav class="site-nav" aria-label="Site">
      <div class="container">
        <ul>
          <li class="brand">
            <a href="${up || './'}" class="brand-link"
              ><img src="${up}logo.svg" alt="" width="28" height="28" /><strong>Till</strong></a
            >
          </li>
        </ul>
        <ul>
          <li><a href="${up}guide/"${current}>Guide</a></li>
          <li class="wide-only"><a href="${up}#stores-title">Stores</a></li>
          <li><a href="${GITHUB}">GitHub</a></li>
          <li>
            <div
              data-scribe-palette
              data-index="${up}search-index.json"
              data-label="Search the guide"
            ></div>
          </li>
        </ul>
      </div>
    </nav>`
}

// The footer of each Workbench site comes from the Workbench footer kit. The copy of the kit is
// in scripts/workbench-footer/ (do not edit it), and the settings of this site are in
// workbench-footer.json. Till is not in the family.json of the kit yet, so the settings have
// `"slug": null`, a name and the local logo: the footer then says "More from Ember Workbench".
// When the kit lists Till, set `"slug": "till"` and remove `"logo"`.
function footer(config, family, up, page) {
  return `    <!-- workbench-footer: written by scripts/build-site.mjs with scripts/workbench-footer/; do not edit -->
    <!-- prettier-ignore -->
    ${renderFooter(config, family, { up, page })}
    <!-- /workbench-footer -->`
}

// The Works on rack of Ember Workbench: a gem for each host and each store of the packages. The
// copy of the kit is in scripts/workbench-works-on/ (do not edit it), and the settings of this
// site are in workbench-works-on.json. The settings have `"targets": []`, because this script
// writes the rack: a source with the two markers of the kit gets the rack between them, and its
// page loads workbench-works-on.css and workbench-works-on.js. After a release, run
// `node scripts/workbench-works-on/works-on.mjs --registries`, then this script.
function worksOn(root) {
  const config = readRackConfig(root)
  const hosts = readHosts(root)
  return (page, html, up) =>
    page.rack ? stampPage(html, renderRack(config, hosts, { up }), up) : html
}

function guideMenu(pages, current) {
  const href = name => (name === 'index' ? './' : `${name}.html`)
  const groups = GUIDE.map(([group, names]) => {
    const items = names.map(n => {
      const here = n === current ? ' aria-current="page"' : ''
      return `<li><a href="${href(n)}"${here}>${esc(pages.get(n).nav ?? pages.get(n).title)}</a></li>`
    })
    return `<li><p>${esc(group)}</p><ul>\n${items.join('\n')}\n</ul></li>`
  })
  return `<nav class="guide-nav" aria-label="Guide">\n<ul>\n${groups.join('\n')}\n</ul>\n</nav>`
}

function pager(pages, current) {
  const i = GUIDE_PAGES.indexOf(current)
  const link = (name, rel, text) =>
    name
      ? `<a class="pager-${rel}" href="${name === 'index' ? './' : `${name}.html`}" rel="${rel}"><span>${text}</span>${esc(pages.get(name).nav ?? pages.get(name).title)}</a>`
      : ''
  return `<nav class="pager" aria-label="Guide pages">\n${[link(GUIDE_PAGES[i - 1], 'prev', 'Before'), link(GUIDE_PAGES[i + 1], 'next', 'Next')].filter(Boolean).join('\n')}\n</nav>`
}

/** All output files of the site: a map from the path in docs/site to the text. */
export function build(root) {
  const read = path => readFileSync(join(root, path), 'utf8')
  const config = JSON.parse(read('workbench-footer.json'))
  const family = JSON.parse(read('scripts/workbench-footer/family.json'))
  const rack = worksOn(root)

  const sources = readdirSync(join(root, 'docs/site/_src/guide')).filter(f => f.endsWith('.html'))
  const extra = sources.map(f => f.slice(0, -5)).filter(n => !GUIDE_PAGES.includes(n))
  if (extra.length) throw new Error(`not in GUIDE in build-site.mjs: ${extra.join(', ')}`)

  const home = { ...parse(read('docs/site/_src/index.html'), '_src/index.html'), url: '' }
  const pages = new Map(
    GUIDE_PAGES.map(name => {
      const file = `docs/site/_src/guide/${name}.html`
      const page = { ...parse(read(file), file), guide: true }
      page.url = name === 'index' ? 'guide/' : `guide/${name}.html`
      return [name, page]
    }),
  )
  for (const page of [home, ...pages.values()]) page.rack = page.body.includes(RACK_START)

  const out = new Map()
  out.set(
    'index.html',
    rack(
      home,
      `${head(home, '')}
  <body>
${nav('', false)}
${expand(home.body, '_src/index.html').trim()}
${footer(config, family, '', 'index.html')}
  </body>
</html>
`,
      '',
    ),
  )
  for (const [name, page] of pages)
    out.set(
      `guide/${name}.html`,
      rack(
        page,
        `${head(page, '../')}
  <body class="guide">
${nav('../', true)}
    <div class="container guide-shell">
      <aside class="guide-side">
${guideMenu(pages, name)}
      </aside>
      <main id="main" class="doc">
${expand(page.body, `_src/guide/${name}.html`).trim()}
${pager(pages, name)}
      </main>
    </div>
${footer(config, family, '../', `guide/${name}.html`)}
  </body>
</html>
`,
        '../',
      ),
    )

  out.set('workbench-footer.css', read('scripts/workbench-footer/footer.css'))
  out.set('workbench-works-on.css', read('scripts/workbench-works-on/rack.css'))
  out.set('workbench-works-on.js', read('scripts/workbench-works-on/rack.js'))
  out.set(
    'sitemap.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[home, ...pages.values()].map(p => `  <url><loc>${ORIGIN}${p.url}</loc></url>`).join('\n')}
</urlset>
`,
  )
  return out
}

/** The output files that differ from the files in docs/site. */
export function stale(root) {
  const site = join(root, 'docs/site')
  return [...build(root)]
    .filter(([name, text]) => {
      const file = join(site, name)
      return !existsSync(file) || readFileSync(file, 'utf8') !== text
    })
    .map(([name]) => name)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  if (process.argv[2] === '--check') {
    const old = stale(root)
    for (const name of old) console.error(`build-site: docs/site/${name} is not current`)
    if (old.length) console.error('build-site: run node scripts/build-site.mjs')
    else console.log('build-site: ok')
    process.exit(old.length ? 1 : 0)
  }
  for (const [name, text] of build(root)) {
    const file = join(root, 'docs/site', name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  console.log('build-site: wrote the pages of docs/site/')
}
