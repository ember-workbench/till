---
'@till-ts/cli': patch
---

`till run --redact` masks a secret of more than one line, and the output of the `--on-change`
command. The CLI does not show a token or a value in an error of an HTTP call. `till init` writes a
reference for a value that looks like a secret. `till scan` fails when it cannot read a secret.
`till sync` keeps the record of each key that it wrote, and writes it last. `till run` says when the
command cannot start, and `--watch` tries again after a store error. `till watch` does not lose an
event that comes during a poll, and `--once` fails when the poll fails.
