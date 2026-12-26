# The Scribe palette of the site

The search of the site is the Scribe command palette, from a prebuilt bundle. On
ember-workbench.dev, the palette of the Workbench takes its place, and searches the same index.

- `sync.mjs` copies the bundle into `docs/site/vendor/scribe-palette/` and `buildIndex` into
  `build-index.mjs` here. The files come from the build of Scribe PR #16, commit `1574cd5`
  (`packages/palette/dist/standalone`). After the Scribe release, copy them from the npm
  package `@scribe-ts/palette` at a pinned version.
- `index.mjs` writes `docs/site/search-index.json` from the HTML pages. The Pages workflow
  runs it. Git ignores the file.
