# @till-ts/cli

## 0.2.1

### Patch Changes

- aaea243: `till run --redact` masks a secret of more than one line, and the output of the `--on-change`
  command. The CLI does not show a token or a value in an error of an HTTP call. `till init` writes a
  reference for a value that looks like a secret. `till scan` fails when it cannot read a secret.
  `till sync` keeps the record of each key that it wrote, and writes it last. `till run` says when the
  command cannot start, and `--watch` tries again after a store error. `till watch` does not lose an
  event that comes during a poll, and `--once` fails when the poll fails.
- Updated dependencies [0d2e873]
- Updated dependencies [df068da]
- Updated dependencies [fcd5813]
- Updated dependencies [6331ccb]
- Updated dependencies [f4b0fa4]
  - @till-ts/1password@0.2.1
  - @till-ts/azure@0.2.1
  - @till-ts/core@0.2.1
  - @till-ts/gcp@0.2.1
  - @till-ts/vault@0.2.1
  - @till-ts/aws@0.2.1
  - @till-ts/dovetail@0.2.1

## 0.2.0

### Patch Changes

- 7a4404c: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [7a4404c]
  - @till-ts/1password@0.2.0
  - @till-ts/aws@0.2.0
  - @till-ts/azure@0.2.0
  - @till-ts/core@0.2.0
  - @till-ts/dovetail@0.2.0
  - @till-ts/gcp@0.2.0
  - @till-ts/vault@0.2.0

## 0.1.1

### Patch Changes

- The release now publishes the gems and the Python packages through OIDC trusted publishing, as it does for npm. No change to the packages.
- Updated dependencies
  - @till-ts/1password@0.1.1
  - @till-ts/aws@0.1.1
  - @till-ts/azure@0.1.1
  - @till-ts/core@0.1.1
  - @till-ts/dovetail@0.1.1
  - @till-ts/gcp@0.1.1
  - @till-ts/vault@0.1.1
