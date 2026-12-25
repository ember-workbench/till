# The Ember Workbench release kit

Each package of the Workbench tools publishes through OIDC trusted publishing. This kit gives
each tool repo the same release workflow and the same scripts. Until trust is set on a package,
an optional token can publish it (see "A token for every repo").

This folder is the source. Each Workbench repo has a copy at `scripts/release-kit/`, and its own
settings in `release-kit.json` at its root. Do not edit a copy. Change the source, then update
each repo. The footer kit (`../footer/`) uses the same pattern.

## When is a package done

A package is done when all four are true:

1. Trust is set. The registry names `joegaudet/<repo>` and the workflow `release.yml` as the
   trusted publisher.
2. The latest version came through OIDC. It has provenance (npm) or an attestation (PyPI,
   RubyGems.org).
3. No token can publish it. On npm, the package has "Require two-factor authentication and
   disallow tokens". On PyPI and RubyGems.org, no API token has a scope for it.
4. No token is stored. The repo and its environments have no `NPM_TOKEN`, `PYPI_TOKEN` or
   `RUBYGEMS_API_KEY` secret, and `bootstrap-publish.yml` is gone.

`audit.mjs` checks rule 2 and the files of rule 4. With a token that can read secrets, it also
checks the secrets. Rules 1 and 3 are not visible from outside: `npm trust list <package>` shows
the trust of a package. While the `NPM_TOKEN` secret of `token.mjs` is there, rule 4 fails, and
the audit says so.

## An app with no npm package

A repo with no public npm package, such as an Electron and PWA app, uses the `app` key and no
`npm` key:

```json
{
  "repo": "joegaudet/kiln",
  "app": {
    "version": "app/package.json",
    "build": "pnpm package:desktop",
    "artifacts": "desktop/out/make/**/*",
    "os": ["macos-latest"]
  }
}
```

The `v*` tag must be on `main` and must be `v` and the `version` of `app.version`. Another tag
does not release. The `app` job builds on each `os`, attests each file, and attaches the files
to the GitHub release. The job runs in the `release` environment. The template gives no secret
to the build step: to sign the app, add the signing secrets to that environment and to the
template.

## When is an app done

An app is done when both are true:

1. Each file of the release has a build provenance attestation. Verify a file with
   `gh attestation verify <file> --repo <owner/name>`.
2. No token is stored. The only secrets are the signing secrets of the app, and they are in the
   protected `release` environment.

## The files

| File                    | What it does                                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `release-kit.mjs`       | Writes `.github/workflows/release.yml` from the template. `--check` fails when the repo is not current. `--from` copies the kit. |
| `templates/release.yml` | The one release workflow: the version PR, the npm job, and the optional PyPI and RubyGems jobs.                            |
| `publish.mjs`           | Publishes each npm package that is not on the registry: `pnpm pack`, then `npm publish --provenance`. Stages it when npm requires a stage. |
| `publish-plan.mjs`      | The decisions of `publish.mjs`: the order, the preflight, and what to skip after a failure.                                |
| `unpublished.mjs`       | Keeps only the built sdists, wheels and gems that PyPI or RubyGems.org do not have.                                        |
| `trust.mjs`             | Sets trust on each npm package (dry run by default). Prints the PyPI and RubyGems.org forms. `--lockdown` disallows tokens.  |
| `claim.mjs`             | Claims a new npm name with a 0.0.0 stub from your laptop, then sets trust. It replaces `bootstrap-publish.yml`.            |
| `audit.mjs`             | Shows how the latest version of each package was published. `--check` fails when a package is not done.                    |
| `registry.mjs`          | The shared parts: `release-kit.json`, the packages of a repo, and the registry queries.                                    |
| `token.mjs`             | Stays in this folder: `--from` copies the other files. Makes one npm token and saves it as `NPM_TOKEN` in each repo and in a file on your laptop. |

The tests are in `_tests/release-kit/` of joegaudet.github.io. Run `npm run test:release-kit`
in `_tests/`.

## The settings: release-kit.json

```json
{
  "repo": "joegaudet/ember-lattice",
  "node": "24.11.1",
  "npm": { "packages": "packages/*", "tag": "fixed", "legalFiles": ["LICENSE.md", "NOTICE"] },
  "pages": false,
  "prebuild": "(cd wasm/ironcalc-wasi && rustup toolchain install) && pnpm prepack:native",
  "pypi": [{ "dir": "python/lattice-grid", "name": "lattice-grid" }],
  "rubygems": [{ "dir": "ruby/lattice-grid", "name": "lattice-grid" }]
}
```

| Key              | Default        | Meaning                                                                                              |
| ---------------- | -------------- | ---------------------------------------------------------------------------------------------------- |
| `repo`           | (required)     | `owner/name` on GitHub. The trusted publishers name it.                                              |
| `node`           | `"24"`         | The Node version of the jobs.                                                                        |
| `npm`            | none           | The npm packages. A repo needs `npm`, `app` or both. With no `npm`, release.yml has no npm job.      |
| `npm.packages`   | (required)     | The folder of the npm packages, and `/*`. Each folder with a public `package.json` publishes.        |
| `npm.tag`        | `"fixed"`      | The `v*` tag must be the version of each public package. Only `fixed` is supported.                  |
| `npm.build`      | `"pnpm build"` | The build before the publish.                                                                        |
| `npm.legalFiles` | none           | The files that each tarball must have, such as the licence and the notices of ported code.           |
| `pages`          | `false`        | After the npm publish, start `pages.yml` on `main`. With no `npm`, it starts after the app job.      |
| `prebuild`       | none           | A command that runs before the PyPI and RubyGems builds, after `pnpm install`.                       |
| `pypi`           | none           | The Python packages: the folder with `pyproject.toml`, and the PyPI name.                            |
| `rubygems`       | none           | The gems: the folder, the gem name, and `gemspec` when the file is not `<name>.gemspec`.             |
| `app`            | none           | An app with files for the GitHub release, and no npm package. See "An app with no npm package".     |
| `app.version`    | (required)     | The `package.json` of the app. The `v*` tag must be `v` and its `version`.                           |
| `app.build`      | (required)     | The command that builds the app files, after `pnpm install`.                                         |
| `app.artifacts`  | (required)     | A glob of the files to attach to the GitHub release, such as `desktop/out/make/**/*`.               |
| `app.os`         | `["ubuntu-latest"]` | The runners of the app job. The job runs once on each.                                          |
| `rubygemsOwner`  | none           | The ID of the RubyGems.org account that owns a new gem. A new gem cannot publish without it.         |

The versions of the Python packages and the gems are not tied to the `v*` tag. A release builds
them, and publishes only a version that the registry does not have. With nothing new, the
publish job does not run.

## Adopt the kit in a repo

1. Write `release-kit.json` at the root.
2. Copy the kit and write the workflow:

   ```bash
   node <this folder>/release-kit.mjs --from <this folder or its raw URL>
   ```

   The raw URL is
   `https://raw.githubusercontent.com/joegaudet/joegaudet.github.io/master/ember-workbench/release-kit/`.
3. Delete `.github/workflows/bootstrap-publish.yml`, `scripts/publish.mjs`,
   `scripts/publish-plan.mjs` and `scripts/publish-plan.test.mjs`.
4. Set the `release` script of `package.json` to `pnpm build && node scripts/release-kit/publish.mjs`.
5. Add `scripts/release-kit/` and `.github/workflows/release.yml` to `.prettierignore`, and
   `scripts/release-kit/**` to the lint ignores. A formatter that changes the copy makes the
   check fail.
6. Add a test that runs the check, for example `scripts/release-kit.test.mjs`:

   ```js
   import assert from 'node:assert/strict'
   import { test } from 'node:test'
   import { fileURLToPath } from 'node:url'
   import { check } from './release-kit/release-kit.mjs'

   test('the release kit is current', () => {
     assert.deepEqual(check(fileURLToPath(new URL('..', import.meta.url))), [])
   })
   ```

## The release App (the version PR and the tag)

One GitHub App, installed on each Workbench repo, does the two steps that `GITHUB_TOKEN` cannot
do. GitHub starts no workflow for a push made with `GITHUB_TOKEN`.

1. On each push to `main` with changesets, the `version` job opens or updates the
   "chore: version packages" PR.
2. When no changesets are left (the version PR was merged), the `version` job tags `v<version>`
   if the tag is not there. The tag starts the publish.

So the merge of the version PR is the only manual step. The App needs Contents (read and write)
and Pull requests (read and write). Each repo has the variable `RELEASE_APP_CLIENT_ID` and the
secret `RELEASE_APP_PRIVATE_KEY`. Without them, the `version` job skips, and `release.sh` opens
the version PR and pushes the tag.

## Set trust (on your laptop)

`npm trust` needs npm 11.15.0 or later, your npm login and 2FA.

```bash
node scripts/release-kit/trust.mjs           # dry run: read the list
node scripts/release-kit/trust.mjs --yes     # set trust
```

The script skips each package whose latest version came through OIDC: trust is set on it. Use
`--all` to include them. The first call asks for 2FA. On the npm page, choose to skip 2FA for
the next 5 minutes. npm lets about 80 packages through one window, so the script waits 2 seconds
between calls. Use `--only a,b` to split a long list.

A new trust setting expires after 2 days if no publish uses it. So set trust at most 2 days before
you push the release tag. A package can have up to 10 trusted publishers. See them with
`npm trust list <package>`. Remove one with `npm trust revoke <package> --id <id>`.

For PyPI and RubyGems.org, the script prints the values to fill in on each site. A name that is
not published yet gets a pending publisher. The environment is `release`.

RubyGems.org creates a gem through a pending publisher only when the workflow names the account
that owns it. Put the ID of your account in `rubygemsOwner`, then run `release-kit.mjs`. The ID is
on the page of your pending trusted publishers. It is also in
`https://rubygems.org/api/v1/gems/<a gem of yours>/owners.json`. Use the ID, not the handle: a
handle can change. The key of the release still pushes the gems that exist.

## Claim a new npm name

npm cannot set trust before a package exists. Before the version PR that adds the package
merges, run:

```bash
node scripts/release-kit/claim.mjs @scope/name           # dry run
node scripts/release-kit/claim.mjs @scope/name --yes
```

The script publishes a 0.0.0 stub from your laptop with 2FA, sets trust, deprecates the stub, and
sets "Require 2FA and disallow tokens". The tag release then publishes the first real version
through OIDC. A new PyPI project or gem needs no stub: add a pending publisher, then release.

When the repo has the `NPM_TOKEN` secret of `token.mjs`, the tag release can publish a new name
with the token, and no stub is necessary. Set trust after that release.

## Lock down

After the release through OIDC, refuse each token publish on npm:

```bash
node scripts/release-kit/trust.mjs --lockdown          # dry run
node scripts/release-kit/trust.mjs --lockdown --yes    # npm access set mfa=publish <package>
```

Without `--all`, the script locks only the packages whose latest version came through OIDC.
After the lockdown, a token cannot rescue a broken release. Fix the workflow and push the tag
again: `publish.mjs` skips each version that is published. The lockdown also stops the token of
`token.mjs` for the package. When all packages are locked, run `token.mjs --remove`.

On PyPI and RubyGems.org, revoke each API token with a scope for the packages. In GitHub, delete
each `NPM_TOKEN`, `PYPI_TOKEN` and `RUBYGEMS_API_KEY` secret, and the `npm-bootstrap`
environment.

## A token for every repo (token.mjs)

`token.mjs` makes one npm token and saves it in two places:

- the `NPM_TOKEN` secret of each Workbench repo: each tool in `../footer/family.json`, and
  dovetail;
- a token file on your laptop: `~/.config/ember-workbench/npmrc`, mode 600.

Run it in your own terminal, from the root of joegaudet.github.io. It needs `gh` with access to
the repos, and `script`. macOS and Linux have `script`.

```bash
node ember-workbench/release-kit/token.mjs                  # dry run: the token and the repos
node ember-workbench/release-kit/token.mjs --yes            # make the token, then save it
```

npm asks for your password and 2FA. The token does not show on the screen. It is not in an
argument, a log or the shell history. `gh secret set` reads it on stdin. Before the script saves
the token, it asks npm who owns the token. A token that npm refuses is not saved.

Options:

- `--paste`: make the token on npmjs.com, then paste it. The paste does not show. Use it when
  `npm token create` fails.
- `--stage-only`: a token that can only stage. Each release then waits for your approval on
  npmjs.com.
- `--expires DAYS`: the life of the token. The default is 30 days.
- `--only OWNER/NAME`: only this repo. `--repo OWNER/NAME` adds a repo.
- `--no-local`: write no token file.
- `--remove --yes`: delete each `NPM_TOKEN` secret and the token file. Then revoke the token
  with `npm token list` and `npm token revoke <id>`.

How a release uses the token:

1. The npm job of `release.yml` gives `NPM_TOKEN` to npm as `NODE_AUTH_TOKEN`.
2. npm tries OIDC first. A package with trust publishes through OIDC, and npm does not use the
   token.
3. When there is no trust setting, npm uses the token. The provenance is still signed with the
   OIDC token of the job.
4. When npm answers `E_STAGE_REQUIRED`, `publish.mjs` stages the version with
   `npm stage publish`. Approve the staged versions on npmjs.com (Staged Packages). One 2FA
   approves a batch.

An environment secret wins over a repo secret. So the script also writes the new token to each
environment that has an `NPM_TOKEN` secret, for example `npm-bootstrap` in dovetail.

To publish from your laptop with the token, give npm the token file:

```bash
NPM_CONFIG_USERCONFIG=~/.config/ember-workbench/npmrc pnpm release
```

Limits:

- npm stops direct publishing with a 2FA-bypass token in January 2027. After that, use a
  stage-only token, or trust.
- `--packages-all` gives the token each package that your npm account can write. It gives no
  rights to an org.
- The token is a bridge. Rules 3 and 4 of "When is a package done" are not true while it is
  there. The aim stays OIDC: set trust, lock down, then run `token.mjs --remove`.

## Audit

```bash
node scripts/release-kit/audit.mjs --check                 # in a repo
node ember-workbench/release-kit/audit.mjs --family ember-workbench/footer/family.json --local ~/dev
node ember-workbench/release-kit/audit.mjs --family ember-workbench/footer/family.json --github --secrets --json audit.json
```

## Change the kit

1. Change a file in this folder, and its test in `_tests/release-kit/`.
2. Run `npm run test:release-kit` in `_tests/`.
3. Push to `master`.
4. In each Workbench repo, run `node scripts/release-kit/release-kit.mjs --from <this folder or its raw URL>`,
   then commit. The check of each repo fails until the copy is current.

Do not rename `release.yml`. Each trusted publisher names the file, so a rename breaks each
one at the same time. The check refuses a repo with no `release.yml`.

## Add a tool

Add the tool to `../footer/family.json`, as for the footer. Copy the kit to the repo, write
`release-kit.json`, and claim each npm name. The audit with `--family` finds the new tool.
