# @till-ts/vault

## 0.2.1

### Patch Changes

- f4b0fa4: A missing key with a name such as `constructor` is an error. The messages do not show the user and
  the password of the address. The provider reads the token file one time for each call. `till doctor`
  does not say that a token is not valid when Vault cannot answer.
- Updated dependencies [fcd5813]
  - @till-ts/core@0.2.1

## 0.2.0

### Patch Changes

- 7a4404c: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [7a4404c]
  - @till-ts/core@0.2.0

## 0.1.1

### Patch Changes

- The release now publishes the gems and the Python packages through OIDC trusted publishing, as it does for npm. No change to the packages.
- Updated dependencies
  - @till-ts/core@0.1.1
