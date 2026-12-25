#!/usr/bin/env node
//
// Claim a new npm name for this repo, so that its first real version publishes through OIDC.
//
//   node scripts/release-kit/claim.mjs @scope/name           dry run: print the plan
//   node scripts/release-kit/claim.mjs @scope/name --yes     claim it
//
// Part of the Ember Workbench release kit (see README.md next to this file). Run it on your
// laptop, with your npm login and 2FA, before the version PR that adds the package merges.
//
// npm cannot set a trusted publisher on a name that does not exist, and it has no pending
// publisher. So this script:
//
//   1. publishes a 0.0.0 stub with no code, from your laptop, with 2FA;
//   2. sets release.yml of this repo as the trusted publisher of the name;
//   3. deprecates the stub, so no one installs it;
//   4. sets "Require 2FA and disallow tokens" on the name.
//
// The tag release then publishes the first real version through OIDC. No token is stored in
// GitHub, and no real version comes from a laptop. PyPI and RubyGems.org do not need a stub:
// both take a pending trusted publisher for a new name (trust.mjs prints the forms).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  NPM_TRUST_MIN,
  compareVersions,
  findRoot,
  npmLatest,
  npmWorkspace,
  publicPackages,
  readConfig,
} from './registry.mjs'
import { lockdownArgs, trustArgs } from './trust.mjs'

export const STUB_VERSION = '0.0.0'
export const DEPRECATION = 'A placeholder that reserves the name. Install a later version.'

/** The package.json of the stub. */
export const stubManifest = (name, config) => ({
  name,
  version: STUB_VERSION,
  description: `Reserved for ${config.repo}. The first real version publishes from GitHub Actions.`,
  license: 'MIT',
  repository: { type: 'git', url: `git+https://github.com/${config.repo}.git` },
  files: ['README.md'],
})

/** The npm commands of a claim, in order, as argument lists. */
export const claimSteps = (name, config, stubDir) => [
  ['publish', stubDir, '--access', 'public'],
  trustArgs(name, config),
  ['deprecate', `${name}@${STUB_VERSION}`, DEPRECATION],
  lockdownArgs(name),
]

/**
 * Waits until the registry shows the stub. npm processes a new package for some minutes after
 * the publish, and `npm deprecate` and `npm access` fail with 404 until it is done.
 */
export async function waitForStub(name, fetch, { tries = 90, delayMs = 10_000, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let i = 0; i < tries; i += 1) {
    if ((await npmLatest(name, fetch)).versions?.includes(STUB_VERSION)) return true
    if (i < tries - 1) await sleep(delayMs)
  }
  return false
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const name = args.find(arg => !arg.startsWith('--'))
  const yes = args.includes('--yes')
  if (!name) {
    console.error('usage: claim.mjs <package name> [--yes]')
    process.exit(2)
  }
  const root = findRoot(process.cwd())
  if (!root) {
    console.error('claim: no release-kit.json in this folder or above it')
    process.exit(2)
  }
  const config = readConfig(root)
  const ours = publicPackages(npmWorkspace(config, { root })).map(p => p.manifest.name)
  if (!ours.includes(name))
    console.log(`! ${name} is not a public package under ${config.npm.packages}. Check the name.`)

  const latest = await npmLatest(name, fetch)
  if (latest.exists) {
    console.error(`${name} is on npm already (latest ${latest.version}). Set trust with trust.mjs.`)
    process.exit(1)
  }

  const stubDir = mkdtempSync(join(tmpdir(), 'release-kit-claim-'))
  try {
    writeFileSync(join(stubDir, 'package.json'), `${JSON.stringify(stubManifest(name, config), null, 2)}\n`)
    writeFileSync(
      join(stubDir, 'README.md'),
      `# ${name}\n\nThis version is a placeholder. It reserves the name for [${config.repo}](https://github.com/${config.repo}).\nInstall a later version.\n`,
    )
    const steps = claimSteps(name, config, stubDir)
    console.log(`Claim ${name} for ${config.repo}:`)
    for (const step of steps) console.log(`  npm ${step.join(' ')}`)
    if (!yes) {
      console.log('\nDry run. Add --yes to run these commands.')
      process.exit(0)
    }
    const npmVersion = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim()
    if (compareVersions(npmVersion, NPM_TRUST_MIN) < 0) {
      console.error(`npm ${npmVersion} has no \`npm trust\`. Run: npm install -g npm@^${NPM_TRUST_MIN}`)
      process.exit(1)
    }
    for (const step of steps) {
      console.log(`\n$ npm ${step.join(' ')}`)
      execFileSync('npm', step, { stdio: 'inherit' })
      if (step[0] === 'publish') {
        console.log(`\nWaiting until npm shows ${name}@${STUB_VERSION} (npm processes a new package first)...`)
        if (!(await waitForStub(name, fetch))) {
          console.error(`${name}@${STUB_VERSION} is not on npm after 15 minutes. Run the other steps by hand later.`)
          process.exit(1)
        }
      }
    }
    console.log(`\n${name} is claimed. The next tag release publishes its first real version.`)
  } finally {
    rmSync(stubDir, { recursive: true, force: true })
  }
}
