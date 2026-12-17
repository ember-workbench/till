import { describe, expect, it } from 'vitest'

import type { Reference } from '@till-ts/core'
import { parseReference } from '@till-ts/core'

import type { AwsClient } from '../src/index.js'
import { awsError, awsSecretsManager, awsSsm } from '../src/index.js'
import * as aws from '../src/index.js'

const refs = (...raws: string[]): Reference[] => raws.map(parseReference)
const ctx = { environment: 'production', env: {}, aws: { region: 'us-east-1' } }

/** A fake client: answers each command by its class name, and logs it. */
function fakeClient(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const configs: unknown[] = []
  const client: AwsClient = {
    async send(command) {
      const c = command as { constructor: { name: string }; input: Record<string, unknown> }
      calls.push({ name: c.constructor.name, input: c.input })
      const result = answer(c.constructor.name, c.input)
      if (result instanceof Error) throw result
      return result
    },
  }
  return { client, calls, configs, make: (config: unknown) => (configs.push(config), client) }
}

const named = (name: string) => Object.assign(new Error('the text of AWS'), { name })

describe('AWS Secrets Manager', () => {
  it('reads the current versions with BatchGetSecretValue and reads JSON fields', async () => {
    const fake = fakeClient(() => ({
      SecretValues: [
        {
          Name: 'acme/production/app',
          VersionId: 'v-1',
          SecretString: JSON.stringify({ database_url: 'postgres://db/acme', port: 5432 }),
        },
      ],
      Errors: [{ SecretId: 'acme/gone', ErrorCode: 'ResourceNotFoundException' }],
    }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs(
        'aws-sm://acme/production/app#database_url',
        'aws-sm://acme/production/app#port',
        'aws-sm://acme/production/app#nope',
        'aws-sm://acme/gone',
      ),
      ctx,
    )
    expect(fake.calls).toEqual([
      {
        name: 'BatchGetSecretValueCommand',
        input: { SecretIdList: ['acme/production/app', 'acme/gone'] },
      },
    ])
    expect(fake.configs).toEqual([{ region: 'us-east-1' }])
    expect(result.get('aws-sm://acme/production/app#database_url')).toEqual({
      ok: true,
      value: 'postgres://db/acme',
      version: 'v-1',
    })
    expect(result.get('aws-sm://acme/production/app#port')).toMatchObject({ value: '5432' })
    expect(result.get('aws-sm://acme/production/app#nope')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
    expect(result.get('aws-sm://acme/gone')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'secret "acme/gone" is not found' },
    })
  })

  it('reads a stage with GetSecretValue', async () => {
    const fake = fakeClient(() => ({ Name: 'acme/app', VersionId: 'v-0', SecretString: 'old' }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://acme/app@AWSPREVIOUS'),
      ctx,
    )
    expect(fake.calls[0]).toEqual({
      name: 'GetSecretValueCommand',
      input: { SecretId: 'acme/app', VersionStage: 'AWSPREVIOUS' },
    })
    expect(result.get('aws-sm://acme/app@AWSPREVIOUS')).toEqual({
      ok: true,
      value: 'old',
      version: 'v-0',
    })
  })

  it('maps SDK errors by name, never by their text', async () => {
    const fake = fakeClient(() => named('AccessDeniedException'))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://acme/app'),
      ctx,
    )
    expect(result.get('aws-sm://acme/app')).toEqual({
      ok: false,
      error: { code: 'access_denied', message: 'AccessDeniedException: secret "acme/app"' },
    })
    expect(awsError(named('CredentialsProviderError'), 'x').code).toBe('unauthenticated')
    expect(awsError(named('ThrottlingException'), 'x').message).not.toContain('the text of AWS')
  })

  it('describes with DescribeSecret: the version at the stage, and no value', async () => {
    const fake = fakeClient(() => ({
      VersionIdsToStages: { 'v-2': ['AWSCURRENT'], 'v-1': ['AWSPREVIOUS'] },
    }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).describe(
      refs('aws-sm://acme/app#a', 'aws-sm://acme/app#b', 'aws-sm://acme/app@AWSPREVIOUS'),
      ctx,
    )
    expect(fake.calls.map(c => c.name)).toEqual(['DescribeSecretCommand'])
    expect(result.get('aws-sm://acme/app#a')).toEqual({ ok: true, version: 'v-2' })
    expect(result.get('aws-sm://acme/app@AWSPREVIOUS')).toEqual({ ok: true, version: 'v-1' })
  })

  it('maps each error name to a store error code', () => {
    expect(awsError(named('ResourceNotFoundException'), 'x').code).toBe('not_found')
    expect(awsError(named('ParameterNotFound'), 'x').code).toBe('not_found')
    expect(awsError(named('AccessDenied'), 'x').code).toBe('access_denied')
    expect(awsError(named('DecryptionFailure'), 'x').code).toBe('access_denied')
    for (const name of [
      'ExpiredTokenException',
      'UnrecognizedClientException',
      'InvalidSignatureException',
      'ExpiredToken',
      'TokenRefreshRequired',
    ])
      expect(awsError(named(name), 'x').code).toBe('unauthenticated')
    expect(awsError(undefined, 'x')).toEqual({
      code: 'unavailable',
      message: 'AWS failed for x (Error)',
    })
    expect(awsError({}, 'x').message).toBe('AWS failed for x (Error)')
  })

  it('reads a binary secret, and an empty secret', async () => {
    const fake = fakeClient(() => ({
      SecretValues: [
        { Name: 'a', VersionId: 'v1', SecretBinary: new TextEncoder().encode('bin') },
        { ARN: 'arn:b', VersionId: 'v2' },
      ],
    }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://a', 'aws-sm://arn:b'),
      ctx,
    )
    expect(result.get('aws-sm://a')).toEqual({ ok: true, value: 'bin', version: 'v1' })
    expect(result.get('aws-sm://arn:b')).toEqual({ ok: true, value: '', version: 'v2' })
  })

  it('gives not_found for a secret that has no value and no error', async () => {
    const fake = fakeClient(() => ({}))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://acme/x'),
      ctx,
    )
    expect(result.get('aws-sm://acme/x')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'secret "acme/x" is not found' },
    })
  })

  it('uses the error code of a failed secret in a batch', async () => {
    const fake = fakeClient(() => ({
      Errors: [{ SecretId: 'acme/x', ErrorCode: 'AccessDeniedException' }],
    }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://acme/x'),
      ctx,
    )
    expect(result.get('aws-sm://acme/x')).toEqual({
      ok: false,
      error: { code: 'access_denied', message: 'AccessDeniedException: secret "acme/x"' },
    })
  })

  it('sends 20 secrets for each BatchGetSecretValue call', async () => {
    const ids = Array.from({ length: 21 }, (_, i) => `s${i}`)
    const fake = fakeClient((_, input) => ({
      SecretValues: (input.SecretIdList as string[]).map(n => ({
        Name: n,
        VersionId: 'v',
        SecretString: n,
      })),
    }))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs(...ids.map(n => `aws-sm://${n}`), 'aws-sm://s0#k'),
      ctx,
    )
    expect(fake.calls.map(c => (c.input.SecretIdList as string[]).length)).toEqual([20, 1])
    expect(result.get('aws-sm://s20')).toEqual({ ok: true, value: 's20', version: 'v' })
  })

  it('maps a failed batch call to an error for each secret', async () => {
    const fake = fakeClient(() => named('ExpiredTokenException'))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://a', 'aws-sm://b'),
      ctx,
    )
    expect(result.get('aws-sm://a')).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    })
    expect(result.get('aws-sm://b')).toMatchObject({
      ok: false,
      error: { code: 'unauthenticated' },
    })
  })

  it('maps a failed stage read to an error with the stage', async () => {
    const fake = fakeClient(() => named('ResourceNotFoundException'))
    const result = await awsSecretsManager({ secretsManager: fake.make }).resolve(
      refs('aws-sm://acme/app@AWSPREVIOUS', 'aws-sm://acme/app#k@AWSPREVIOUS'),
      ctx,
    )
    expect(fake.calls).toHaveLength(1)
    expect(result.get('aws-sm://acme/app@AWSPREVIOUS')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'secret "acme/app" at stage AWSPREVIOUS is not found' },
    })
    expect(result.get('aws-sm://acme/app#k@AWSPREVIOUS')).toMatchObject({ ok: false })
  })

  it('maps a failed DescribeSecret to an error for each reference', async () => {
    const fake = fakeClient(() => named('AccessDeniedException'))
    const result = await awsSecretsManager({ secretsManager: fake.make }).describe(
      refs('aws-sm://acme/app', 'aws-sm://acme/app#k'),
      ctx,
    )
    const error = { code: 'access_denied', message: 'AccessDeniedException: secret "acme/app"' }
    expect(result.get('aws-sm://acme/app')).toEqual({ ok: false, error })
    expect(result.get('aws-sm://acme/app#k')).toEqual({ ok: false, error })
  })

  it('gives not_found when DescribeSecret has no version at the stage', async () => {
    const fake = fakeClient(() => ({}))
    const result = await awsSecretsManager({ secretsManager: fake.make }).describe(
      refs('aws-sm://acme/app', 'aws-sm://acme/app@AWSPREVIOUS'),
      ctx,
    )
    expect(result.get('aws-sm://acme/app')).toEqual({
      ok: false,
      error: {
        code: 'not_found',
        message: 'secret "acme/app" has no version at stage AWSCURRENT',
      },
    })
    expect(result.get('aws-sm://acme/app@AWSPREVIOUS')).toMatchObject({
      error: { message: 'secret "acme/app" has no version at stage AWSPREVIOUS' },
    })
  })

  it('passes the profile and the region to the client', async () => {
    const fake = fakeClient(() => ({ VersionIdsToStages: {} }))
    await awsSecretsManager({ secretsManager: fake.make }).describe(refs('aws-sm://a'), {
      ...ctx,
      aws: { region: 'eu-west-1', profile: 'prod' },
    })
    await awsSecretsManager({ secretsManager: fake.make }).describe(refs('aws-sm://a'), {
      environment: 'production',
      env: {},
    })
    expect(fake.configs).toEqual([{ region: 'eu-west-1', profile: 'prod' }, {}])
  })

  it('has no method that writes', () => {
    expect(Object.keys(awsSecretsManager()).sort()).toEqual([
      'describe',
      'doctor',
      'name',
      'resolve',
      'scheme',
    ])
    expect(Object.keys(awsSsm()).sort()).toEqual([
      'describe',
      'doctor',
      'name',
      'resolve',
      'scheme',
    ])
  })
})

describe('AWS SSM', () => {
  it('reads parameters with GetParameters and decryption, 10 for each call', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `/acme/p${i}`)
    const fake = fakeClient((_, input) => ({
      Parameters: (input.Names as string[])
        .filter(n => n !== '/acme/p3')
        .map(n => ({ Name: n, Value: `value of ${n}`, Version: 3 })),
    }))
    const result = await awsSsm({ ssm: fake.make }).resolve(
      refs(...names.map(n => `aws-ssm://${n}`)),
      ctx,
    )
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]!.input.WithDecryption).toBe(true)
    expect(result.get('aws-ssm:///acme/p0')).toEqual({
      ok: true,
      value: 'value of /acme/p0',
      version: '3',
    })
    expect(result.get('aws-ssm:///acme/p3')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    })
  })

  it('describes with DescribeParameters', async () => {
    const fake = fakeClient(() => ({ Parameters: [{ Name: '/acme/dsn', Version: 7 }] }))
    const result = await awsSsm({ ssm: fake.make }).describe(
      refs('aws-ssm:///acme/dsn', 'aws-ssm:///acme/none'),
      ctx,
    )
    expect(fake.calls[0]!.name).toBe('DescribeParametersCommand')
    expect(result.get('aws-ssm:///acme/dsn')).toEqual({ ok: true, version: '7' })
    expect(result.get('aws-ssm:///acme/none')).toMatchObject({ ok: false })
  })

  it('reports AccessDenied with the action', async () => {
    const fake = fakeClient(() => named('AccessDeniedException'))
    const result = await awsSsm({ ssm: fake.make }).resolve(
      refs('aws-ssm:///acme/production/sentry_dsn'),
      ctx,
    )
    expect(result.get('aws-ssm:///acme/production/sentry_dsn')).toEqual({
      ok: false,
      error: {
        code: 'access_denied',
        message: 'AccessDeniedException: ssm:GetParameters on /acme/production/sentry_dsn',
      },
    })
  })

  it('maps a failed GetParameters call to an error for each name', async () => {
    const fake = fakeClient(() => named('ThrottlingException'))
    const result = await awsSsm({ ssm: fake.make }).resolve(
      refs('aws-ssm:///a', 'aws-ssm:///b'),
      ctx,
    )
    expect(result.get('aws-ssm:///a')).toEqual({
      ok: false,
      error: {
        code: 'unavailable',
        message: 'AWS failed for ssm:GetParameters on /a (ThrottlingException)',
      },
    })
    expect(result.get('aws-ssm:///b')).toMatchObject({ ok: false })
  })

  it('finds a parameter by its ARN, with an empty value and no version', async () => {
    const fake = fakeClient(() => ({ Parameters: [{ ARN: '/a' }] }))
    const result = await awsSsm({ ssm: fake.make }).resolve(refs('aws-ssm:///a'), ctx)
    expect(result.get('aws-ssm:///a')).toEqual({ ok: true, value: '', version: '' })
  })

  it('follows NextToken in DescribeParameters', async () => {
    const fake = fakeClient((_, input) =>
      input.NextToken
        ? { Parameters: [{ Name: '/b' }] }
        : { Parameters: [{ Name: '/a', Version: 2 }, {}], NextToken: 't1' },
    )
    const result = await awsSsm({ ssm: fake.make }).describe(
      refs('aws-ssm:///a', 'aws-ssm:///b', 'aws-ssm:///c'),
      ctx,
    )
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]!.input).toEqual({
      ParameterFilters: [{ Key: 'Name', Option: 'Equals', Values: ['/a', '/b', '/c'] }],
      MaxResults: 50,
    })
    expect(fake.calls[1]!.input.NextToken).toBe('t1')
    expect(result.get('aws-ssm:///a')).toEqual({ ok: true, version: '2' })
    expect(result.get('aws-ssm:///b')).toEqual({ ok: true, version: '0' })
    expect(result.get('aws-ssm:///c')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'parameter "/c" is not found' },
    })
  })

  it('maps a failed DescribeParameters call to an error for each name', async () => {
    const fake = fakeClient(() => named('AccessDeniedException'))
    const result = await awsSsm({ ssm: fake.make }).describe(refs('aws-ssm:///a'), ctx)
    expect(result.get('aws-ssm:///a')).toEqual({
      ok: false,
      error: {
        code: 'access_denied',
        message: 'AccessDeniedException: ssm:DescribeParameters on /a',
      },
    })
  })

  it('has a doctor that checks the AWS credentials', async () => {
    const checks = await awsSsm().doctor!({ environment: 'production', env: {}, aws: {} })
    expect(checks).toHaveLength(1)
    expect(typeof checks[0]!.ok).toBe('boolean')
    expect(await awsSecretsManager().doctor!(ctx)).toHaveLength(1)
    expect(Object.keys(aws).sort()).toEqual([
      'awsError',
      'awsSecretsManager',
      'awsSsm',
      'secretsManager',
      'ssm',
    ])
  })
})
