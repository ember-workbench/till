# @till-ts/node

## 0.2.1

### Patch Changes

- ac69554: `load()` and `refresh()` report a store value that does not have its type. A refresh of one key keeps
  a `json` key that holds a string. The watch reads the changed keys when the store does not describe
  another key, or when another key has a bad value. `applyNotice()` rejects for a store value that does
  not have its type, so add a `catch` where you call it. A page keeps its end in a Hono app that gives
  the length of the page. `injectPublicResponse` gives back a response with no body.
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
