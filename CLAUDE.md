# Till

Contributor guide: [CONTRIBUTING.md](CONTRIBUTING.md). The gates are in its "The gate" section.
Run them. Do not assume them.

The design is in `docs/one-pagers/2026-12-03-till/` and `docs/adr/`. Do not reopen a decision
that an ADR records without a question to Joe. If a prototype shows that a decision is wrong, say
so, and write a new ADR.

`spec/SPEC.md` is the source of truth. The TypeScript, Ruby and Python code must pass the same
vectors in `spec/vectors/`. A change to the spec needs a change to the vectors and to each
implementation in the same PR.

Security rules (`spec/THREAT-MODEL.md`): no output holds a `secret` value; a provider never
writes to a store; only `public` keys reach the browser or Dovetail. Each change has a test for
the rule it touches.

Write the docs, the site and the messages in ASD-STE100 (Simplified Technical English).

Before a change to the site or the guide, read https://ember-workbench.dev/BRAND.md. It gives the
type, the code colours, the copy rules and the checks of each Workbench site.
