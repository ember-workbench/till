# @till-ts/core

## 0.2.1

### Patch Changes

- fcd5813: A YAML error of `till.yml` does not show the text of the file, which can be a secret. A name such as
  `constructor` is not a field of a JSON secret or of `till.yml`. `till gen` writes a `json` default
  that is a string, and a description with a quotation mark or a backslash, correctly.

## 0.2.0

### Patch Changes

- 7a4404c: The homepage and the docs links are now on https://ember-workbench.dev/.

## 0.1.1

### Patch Changes

- The release now publishes the gems and the Python packages through OIDC trusted publishing, as it does for npm. No change to the packages.
