---
'@till-ts/core': patch
---

A YAML error of `till.yml` does not show the text of the file, which can be a secret. A name such as
`constructor` is not a field of a JSON secret or of `till.yml`. `till gen` writes a `json` default
that is a string, and a description with a quotation mark or a backslash, correctly.
