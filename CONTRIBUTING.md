# Contributing

Till is one repo with three languages. The TypeScript packages use a pnpm workspace and Node
22.12 or later. The gems use Bundler and Ruby 3.3 or later. The Python packages use uv and Python
3.11 or later.

## The gate

Run all of these before you push. CI runs the same checks.

```bash
pnpm install
pnpm format:check
pnpm build
pnpm lint
pnpm typecheck
pnpm test            # Vitest for the packages; node:test for the spec, the site and the publish plan
pnpm ruby:check      # RuboCop, Steep and RSpec for ruby/till and ruby/till-rails
pnpm python:check    # Ruff, mypy (strict) and pytest for python/till-core and python/till-django
node scripts/build-site.mjs --check
```

Packages import the **built** output of other packages. Run `pnpm build` after a change to
`@till-ts/core`, before you test a package that uses it.

## The spec and the vectors

`spec/SPEC.md` is the source of truth. `spec/VERSION` holds its version, and each core has a
`SPEC_VERSION` constant that a test checks against that file. The TypeScript, Ruby and Python code
must pass the same vectors in `spec/vectors/`:

| File              | Contents                                                                           |
| ----------------- | ---------------------------------------------------------------------------------- |
| `references.json` | The reference forms of each store.                                                 |
| `coercion.json`   | The coercion of each type, and the error of each bad value.                        |
| `manifests.json`  | Valid and invalid manifests, with the error codes.                                 |
| `inject.json`     | The JSON and the tag of the browser config.                                        |
| `codegen/`        | A manifest, the env contract, and the files that `till gen` writes, byte for byte. |

When you change the spec, change the version, the vectors and all three cores in the same PR.
`spec/till.schema.json` is the JSON Schema of `till.yml`; `scripts/spec.test.mjs` checks it
against the vectors.

## Security rules

Read `spec/THREAT-MODEL.md` first. In each change:

- No output, error or log line holds a `secret` value. A test of each new command or error
  checks this.
- A store provider has no method that writes.
- Only `public` keys go to the browser config, to `TillPublic`, and over Dovetail.

## The site

The site is `docs/site`. The sources are in `docs/site/_src`; `node scripts/build-site.mjs` writes
the pages, and the output is committed. `pages.yml` publishes `docs/site` to GitHub Pages. The
header, the footer and the look of the pages (`workbench-landing.css`, `workbench-guide.css`) come
from `scripts/workbench-footer` (a copy of the Ember Workbench kit: do not edit it).
`docs/site/site.css` has only what the pages of Till need more.

The Works on rack at the top of `#servers` shows a gem for each host and each store of the
packages. Its settings are in `workbench-works-on.json`, and the kit is a copy in
`scripts/workbench-works-on/` (do not edit it). `build-site.mjs` writes the rack, so the settings
have no targets. After a release, run `node scripts/workbench-works-on/works-on.mjs --registries`,
then `node scripts/build-site.mjs`.

On ember-workbench.dev, the search in the header and the footer opens the palette of the Workbench.
On another host, `docs/site/site.js` opens the Scribe command palette of this site. The bundle is a copy in
`docs/site/vendor/scribe-palette/`. `pages.yml` runs `node scripts/scribe-palette/index.mjs`
before the upload, and the script writes `docs/site/search-index.json`. Run it before a local
preview, or the search finds nothing. `scripts/scribe-palette/README.md` tells how to update the
bundle.

## The binaries

`pnpm binary` builds the single-file `till` binaries with `bun build --compile` into
`packages/cli/bin-dist/`. The release workflow attaches them to the GitHub release.

## Releasing

The [release kit](https://github.com/ember-workbench/release-kit) manages releases through `.github/workflows/release.yml`.
Each push to `main` starts Changesets and CI in parallel.
Changesets opens a draft version PR when changesets are pending. Updates preserve its draft or ready state.

1. Add a changeset with `pnpm changeset` for each change to a published package.
2. Review the proposed versions and changelogs in the version PR.
3. Select **Ready for review** to run product tests. All draft PRs skip these tests.
4. Merge the version PR after the checks pass.

After CI passes on the merge commit, the release App verifies the version changes and creates the tag.
The tag starts automatic publication. You can ignore the generic Changesets suggestion to publish manually.
The npm job uses trusted publishing with provenance and skips published versions.
The optional `NPM_TOKEN` supports packages without trusted publishing.

For the local tools, install dependencies in an adjacent `release-kit` checkout with `npm ci`.

The separate `binaries.yml` workflow attaches the Till binaries after publication.

Each registry publishes through OIDC trusted publishing. No registry token is stored in GitHub.
The trusted publisher of each package is the repository `ember-workbench/till`, the workflow
`release.yml`, and (for PyPI and RubyGems.org) the environment `release`.

- npm: the 13 `@till-ts/*` packages. Trust is set on each one. For a new package, claim the name
  from your laptop first: `node ../release-kit/tools/claim.mjs <name> --yes`. It publishes a
  deprecated 0.0.0 stub with 2FA and sets the trust.
- RubyGems.org: the gems `till` and `till-rails`.
- PyPI: `till-core` and `till-django`. Before the first release of a new name, add a pending
  trusted publisher on PyPI. `node ../release-kit/tools/trust.mjs` prints the values.

The gems and the Python packages have their own versions, which the `v*` tag does not set. A
release publishes each version that the registry does not have. The gems and the wheels do not
carry the `till` binary yet: their `till` command tells the user to install `@till-ts/cli`.

The version job runs only when the variable `RELEASE_APP_CLIENT_ID` and the secret
`RELEASE_APP_PRIVATE_KEY` of the release GitHub App are set.
