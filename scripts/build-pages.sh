#!/usr/bin/env bash
set -eo pipefail

node --test scripts/site.test.mjs scripts/workbench-footer.test.mjs scripts/scribe-palette.test.mjs
node scripts/scribe-palette/index.mjs
mkdir -p _site/docs
cp -R docs/site/. _site/
cp -R docs/index.html docs/one-pagers docs/adr _site/docs/
