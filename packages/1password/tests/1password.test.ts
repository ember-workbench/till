import { describe, expect, it } from 'vitest'

import type { Reference } from '@till-ts/core'
import { parseReference } from '@till-ts/core'

import type { OpRunner, RunResult } from '../src/index.js'
import { findField, onePassword, opError } from '../src/index.js'

const refs = (...raws: string[]): Reference[] => raws.map(parseReference)
const ctx = { environment: 'development', env: {} }

const stripe = {
  id: 'abc',
  version: 4,
  fields: [
    { id: 'secret_key', label: 'secret_key', value: 'sk_test_51abc' },
    {
      id: 'pk',
      label: 'publishable_key',
      value: 'pk_test_51abc',
      section: { id: 's1', label: 'live' },
    },
    {
      id: 'pk2',
      label: 'publishable_key',
      value: 'pk_test_other',
      section: { id: 's2', label: 'test' },
    },
  ],
}

function fakeOp(items: Record<string, unknown>, failures: Record<string, RunResult> = {}) {
  const calls: string[][] = []
  const run: OpRunner = async args => {
    calls.push(args)
    const key = `${args[4]}/${args[2]}`
    if (failures[key]) return failures[key]
    if (key in items) return { code: 0, stdout: JSON.stringify(items[key]), stderr: '' }
    return {
      code: 1,
      stdout: '',
      stderr: `[ERROR] "${args[2]}" isn't an item in the "${args[4]}" vault.`,
    }
  }
  return { run, calls }
}

describe('the 1Password provider', () => {
  it('reads the fields of one item with one op call', async () => {
    const op = fakeOp({ 'Acme Dev/Stripe': stripe })
    const result = await onePassword({ run: op.run }).resolve(
      refs('op://Acme Dev/Stripe/secret_key', 'op://Acme Dev/Stripe/live/publishable_key'),
      ctx,
    )
    expect(op.calls).toEqual([['item', 'get', 'Stripe', '--vault', 'Acme Dev', '--format', 'json']])
    expect(result.get('op://Acme Dev/Stripe/secret_key')).toEqual({
      ok: true,
      value: 'sk_test_51abc',
      version: 'abc@4',
    })
    expect(result.get('op://Acme Dev/Stripe/live/publishable_key')).toMatchObject({
      value: 'pk_test_51abc',
    })
  })

  it('says when a field is not found or is not one field', async () => {
    const op = fakeOp({ 'Acme/Stripe': stripe })
    const result = await onePassword({ run: op.run }).resolve(
      refs('op://Acme/Stripe/nope', 'op://Acme/Stripe/publishable_key'),
      ctx,
    )
    expect(result.get('op://Acme/Stripe/nope')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'field "nope" of item "Stripe" is not found' },
    })
    expect(result.get('op://Acme/Stripe/publishable_key')).toMatchObject({
      ok: false,
      error: {
        code: 'invalid',
        message:
          'more than one field matches field "publishable_key" of item "Stripe": add the section to the reference',
      },
    })
  })

  it('maps op errors to store errors, without the text of op', async () => {
    const op = fakeOp({})
    const result = await onePassword({ run: op.run }).resolve(
      refs('op://Acme/Mailgun/api_key'),
      ctx,
    )
    expect(result.get('op://Acme/Mailgun/api_key')).toEqual({
      ok: false,
      error: {
        code: 'not_found',
        message: 'item "Mailgun" in vault "Acme": the item is not found',
      },
    })
    expect(opError({ code: 1, stdout: '', stderr: 'account is not signed in' }, 'x').code).toBe(
      'unauthenticated',
    )
    expect(opError({ code: 1, stdout: '', stderr: 'the 1Password app is locked' }, 'x').code).toBe(
      'locked',
    )
    expect(opError({ code: 127, stdout: '', stderr: 'ENOENT' }, 'x').code).toBe('unavailable')
  })

  it('passes the account of the environment', async () => {
    const op = fakeOp({ 'Acme/Stripe': stripe })
    await onePassword({ run: op.run }).resolve(refs('op://Acme/Stripe/secret_key'), {
      ...ctx,
      op: { account: 'acme.1password.com' },
    })
    const at = op.calls[0]!.indexOf('--account')
    expect(op.calls[0]!.slice(at, at + 2)).toEqual(['--account', 'acme.1password.com'])
  })

  it('describes with the version only', async () => {
    const op = fakeOp({ 'Acme/Stripe': stripe })
    const result = await onePassword({ run: op.run }).describe(
      refs('op://Acme/Stripe/secret_key'),
      ctx,
    )
    expect(result.get('op://Acme/Stripe/secret_key')).toEqual({ ok: true, version: 'abc@4' })
  })

  it('gives the store error of each text of op', () => {
    const cli = 'the 1Password CLI (op) is not installed. Install it, then run `op signin`'
    const signIn = 'op is not signed in. Run `op signin`, or set OP_SERVICE_ACCOUNT_TOKEN'
    const cases: [string, string, string][] = [
      ['spawn ENOENT', 'unavailable', cli],
      ['the app is LOCKED', 'locked', 'the 1Password app is locked'],
      ['unlock the app', 'locked', 'the 1Password app is locked'],
      ['you are not currently signed in', 'unauthenticated', signIn],
      ['No accounts configured', 'unauthenticated', signIn],
      ['session expired', 'unauthenticated', signIn],
      ['sign in first', 'unauthenticated', signIn],
      ['authorization prompt dismissed', 'unauthenticated', signIn],
      ['authentication failed', 'unauthenticated', signIn],
      ['401: Unauthorized', 'unauthenticated', signIn],
      ['invalid token', 'unauthenticated', signIn],
      [`"x" isn't a vault in this account`, 'not_found', 'it: the vault is not found'],
      ['vault x not found', 'not_found', 'it: the vault is not found'],
      ['no vault', 'not_found', 'it: the vault is not found'],
      [`"x" isn't an item`, 'not_found', 'it: the item is not found'],
      ['no item', 'not_found', 'it: the item is not found'],
      ['404 not found', 'not_found', 'it: the item is not found'],
      ['no permission', 'access_denied', 'it: access is denied'],
      ['403 Forbidden', 'access_denied', 'it: access is denied'],
      ['access denied', 'access_denied', 'it: access is denied'],
      ['not authorized', 'access_denied', 'it: access is denied'],
      ['sk_live_x', 'unavailable', 'op failed for it (exit code 6)'],
    ]
    for (const [stderr, code, message] of cases)
      expect(opError({ code: 6, stdout: '', stderr }, 'it'), stderr).toEqual({ code, message })
    expect(opError({ code: 127, stdout: '', stderr: '' }, 'it').message).toBe(cli)
  })

  it('finds a field by its id and a section by its id, in any letter case for a label', () => {
    const find = (raw: string) =>
      findField(stripe, parseReference(raw) as Parameters<typeof findField>[1]).map(f => f.id)
    expect(find('op://a/b/PUBLISHABLE_KEY')).toEqual(['pk', 'pk2'])
    expect(find('op://a/b/pk2')).toEqual(['pk2'])
    expect(find('op://a/b/PK2')).toEqual([])
    expect(find('op://a/b/LIVE/publishable_key')).toEqual(['pk'])
    expect(find('op://a/b/s2/publishable_key')).toEqual(['pk2'])
    expect(find('op://a/b/S2/publishable_key')).toEqual([])
    expect(find('op://a/b/live/secret_key')).toEqual([])
    expect(findField({}, parseReference('op://a/b/c') as Parameters<typeof findField>[1])).toEqual(
      [],
    )
  })

  it('reads an item with no id, no version and no value', async () => {
    const op = fakeOp({ 'Acme/Bare': { fields: [{ label: 'a' }] } })
    const raw = 'op://Acme/Bare/a'
    expect((await onePassword({ run: op.run }).resolve(refs(raw), ctx)).get(raw)).toEqual({
      ok: true,
      value: '',
      version: 'Bare@0',
    })
  })

  it('does not show the output of op when it is not JSON', async () => {
    const raw = 'op://Acme/Stripe/a'
    const p = onePassword({ run: async () => ({ code: 0, stdout: 'sk_live_x', stderr: '' }) })
    const error = {
      code: 'invalid',
      message: 'op gave output that is not JSON for item "Stripe" in vault "Acme"',
    }
    expect((await p.resolve(refs(raw), ctx)).get(raw)).toEqual({ ok: false, error })
    expect((await p.describe(refs(raw), ctx)).get(raw)).toEqual({ ok: false, error })
  })

  describe('doctor', () => {
    const op = (whoami: number, version = 0) => {
      const calls: string[][] = []
      const run: OpRunner = async args => {
        calls.push(args)
        return args[0] === 'whoami'
          ? { code: whoami, stdout: '', stderr: '' }
          : { code: version, stdout: '2.30.0\n', stderr: '' }
      }
      return { calls, doctor: onePassword({ run }).doctor! }
    }
    const cli = { ok: true, label: '1Password CLI (op 2.30.0)' }

    it('checks the CLI and the account', async () => {
      expect(await op(0).doctor(ctx)).toEqual([cli, { ok: true, label: 'op: signed in' }])
      expect(await op(0).doctor({ ...ctx, env: { OP_SERVICE_ACCOUNT_TOKEN: 'ops_x' } })).toEqual([
        cli,
        { ok: true, label: 'op: signed in with a service account' },
      ])
    })

    it('checks the account of the environment', async () => {
      const fake = op(0)
      await fake.doctor({ ...ctx, op: { account: 'acme.1password.com' } })
      await fake.doctor(ctx)
      expect(fake.calls.filter(c => c[0] === 'whoami')).toEqual([
        ['whoami', '--format', 'json', '--account', 'acme.1password.com'],
        ['whoami', '--format', 'json'],
      ])
    })

    it('says what to do when op is not signed in or not installed', async () => {
      expect(await op(1).doctor(ctx)).toEqual([
        cli,
        {
          ok: false,
          label: 'op: not signed in',
          hint: 'Run `op signin` (or turn on the app integration), or set OP_SERVICE_ACCOUNT_TOKEN in CI',
        },
      ])
      const none = op(0, 127)
      expect(await none.doctor(ctx)).toEqual([
        {
          ok: false,
          label: '1Password CLI (op)',
          hint: 'Install the 1Password CLI: https://developer.1password.com/docs/cli/get-started/',
        },
      ])
      expect(none.calls).toEqual([['--version']])
    })
  })

  it('does not read the name of an item as a text of op', async () => {
    const op = fakeOp({})
    const raw = 'op://Unlock keys/Sign in with Apple/key'
    expect((await onePassword({ run: op.run }).resolve(refs(raw), ctx)).get(raw)).toEqual({
      ok: false,
      error: {
        code: 'not_found',
        message: 'item "Sign in with Apple" in vault "Unlock keys": the item is not found',
      },
    })
  })

  it.each(['Sign in with Apple', 'Unlock keys', 'Monitor 27" sign in'])(
    'does not read the name %j in an error that it does not know',
    async item => {
      const stderr = `[ERROR] More than one item with ID "x" exist for the item "${item}" in vault "Office"`
      const op = fakeOp({}, { [`Office/${item}`]: { code: 1, stdout: '', stderr } })
      const raw = `op://Office/${item}/key`
      expect((await onePassword({ run: op.run }).resolve(refs(raw), ctx)).get(raw)).toMatchObject({
        ok: false,
        error: { code: 'unavailable' },
      })
    },
  )

  it('knows the error of an item with a quotation mark in its name', async () => {
    const op = fakeOp({})
    const raw = 'op://Office/Monitor 27" login/key'
    expect((await onePassword({ run: op.run }).resolve(refs(raw), ctx)).get(raw)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  it('has no method that writes', () => {
    expect(Object.keys(onePassword()).sort()).toEqual([
      'describe',
      'doctor',
      'name',
      'resolve',
      'scheme',
    ])
  })
})
