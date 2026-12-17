// The AWS stores: Secrets Manager (aws-sm://) and SSM Parameter Store (aws-ssm://). The
// credentials come from the default AWS chain: env vars, the profile, SSO, or the role of the
// task or the instance. `describe` reads metadata only (DescribeSecret, DescribeParameters), so
// a watcher needs no kms:Decrypt.
import {
  BatchGetSecretValueCommand,
  DescribeSecretCommand,
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager'
import { DescribeParametersCommand, GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm'
import type {
  AwsSmReference,
  AwsSsmReference,
  Description,
  DoctorCheck,
  Provider,
  ProviderContext,
  Reference,
  Resolution,
  StoreError,
} from '@till-ts/core'
import { groupBy, jsonField, mapLimit, storeError } from '@till-ts/core'

/** The part of an AWS SDK client that Till uses. A test gives a fake. */
export interface AwsClient {
  send(command: unknown): Promise<unknown>
}

export interface AwsOptions {
  /** Makes the client for a region and a profile. Default: the AWS SDK client. */
  secretsManager?: (config: { region?: string; profile?: string }) => AwsClient
  ssm?: (config: { region?: string; profile?: string }) => AwsClient
  concurrency?: number
}

const NOT_FOUND = ['ResourceNotFoundException', 'ParameterNotFound']
const ACCESS_DENIED = ['AccessDeniedException', 'AccessDenied', 'DecryptionFailure']
const UNAUTHENTICATED = [
  'CredentialsProviderError',
  'ExpiredTokenException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'ExpiredToken',
  'TokenRefreshRequired',
]

/** The store error for an AWS SDK error. Only the name of the error is used, not its text. */
export function awsError(error: unknown, what: string): StoreError {
  const name = (error as { name?: string })?.name ?? 'Error'
  if (NOT_FOUND.includes(name)) return storeError('not_found', `${what} is not found`)
  if (ACCESS_DENIED.includes(name)) return storeError('access_denied', `${name}: ${what}`)
  if (UNAUTHENTICATED.includes(name))
    return storeError(
      'unauthenticated',
      `no valid AWS credentials (${name}). Sign in, for example with \`aws sso login\``,
    )
  return storeError('unavailable', `AWS failed for ${what} (${name})`)
}

function config(context: ProviderContext) {
  return {
    ...(context.aws?.region ? { region: context.aws.region } : {}),
    ...(context.aws?.profile ? { profile: context.aws.profile } : {}),
  }
}

type SmRef = AwsSmReference & { raw: string }
type SsmRef = AwsSsmReference & { raw: string }

interface SecretValue {
  ARN?: string
  Name?: string
  VersionId?: string
  SecretString?: string
  SecretBinary?: Uint8Array
}

const BATCH = 20

function valueOf(secret: SecretValue): string {
  if (secret.SecretString !== undefined) return secret.SecretString
  return secret.SecretBinary ? new TextDecoder().decode(secret.SecretBinary) : ''
}

function finish(ref: SmRef, secret: SecretValue): Resolution {
  const version = secret.VersionId ?? ''
  if (ref.jsonKey === null) return { ok: true, value: valueOf(secret), version }
  const field = jsonField(valueOf(secret), ref.jsonKey, `secret "${ref.secretId}"`)
  return field.ok ? { ...field, version } : field
}

type SecretStore = Map<string, SecretValue | StoreError>

interface BatchResult {
  SecretValues?: SecretValue[]
  Errors?: { SecretId?: string; ErrorCode?: string }[]
}

/** The current versions: BatchGetSecretValue, 20 secrets for each call. */
async function readCurrent(client: AwsClient, refs: SmRef[], secrets: SecretStore) {
  const current = [...new Set(refs.filter(r => r.stage === null).map(r => r.secretId))]
  for (let i = 0; i < current.length; i += BATCH) {
    const ids = current.slice(i, i + BATCH)
    try {
      const result = (await client.send(
        new BatchGetSecretValueCommand({ SecretIdList: ids }),
      )) as BatchResult
      for (const id of ids) secrets.set(id, batchEntry(result, id))
    } catch (error) {
      for (const id of ids) secrets.set(id, awsError(error, `secret "${id}"`))
    }
  }
}

function batchEntry(result: BatchResult, id: string): SecretValue | StoreError {
  const found = result.SecretValues?.find(s => s.Name === id || s.ARN === id)
  if (found) return found
  const failed = result.Errors?.find(e => e.SecretId === id)
  return awsError({ name: failed?.ErrorCode ?? 'ResourceNotFoundException' }, `secret "${id}"`)
}

/** A version stage needs GetSecretValue for each secret and stage. */
async function readStaged(
  client: AwsClient,
  refs: SmRef[],
  concurrency: number,
  secrets: SecretStore,
) {
  const staged = [
    ...groupBy(
      refs.filter(r => r.stage !== null),
      r => `${r.secretId}@${r.stage}`,
    ).values(),
  ]
  await mapLimit(staged, concurrency, async group => {
    const { secretId, stage } = group[0]!
    try {
      const result = (await client.send(
        new GetSecretValueCommand({ SecretId: secretId, VersionStage: stage! }),
      )) as SecretValue
      secrets.set(`${secretId}@${stage}`, result)
    } catch (error) {
      secrets.set(`${secretId}@${stage}`, awsError(error, `secret "${secretId}" at stage ${stage}`))
    }
  })
}

/** The stages of a secret, or the error of DescribeSecret. */
async function readStages(client: AwsClient, secretId: string) {
  try {
    const result = (await client.send(new DescribeSecretCommand({ SecretId: secretId }))) as {
      VersionIdsToStages?: Record<string, string[]>
    }
    return { stages: result.VersionIdsToStages ?? {} }
  } catch (error) {
    return { failure: awsError(error, `secret "${secretId}"`) }
  }
}

function describeStage(
  secretId: string,
  ref: SmRef,
  stages: Record<string, string[]>,
): Description {
  const stage = ref.stage ?? 'AWSCURRENT'
  const version = Object.entries(stages).find(([, s]) => s.includes(stage))?.[0]
  if (version) return { ok: true, version }
  return {
    ok: false,
    error: storeError('not_found', `secret "${secretId}" has no version at stage ${stage}`),
  }
}

/** AWS Secrets Manager: `aws-sm://<secret-id>[#<json-key>][@<stage>]`. */
export function awsSecretsManager(options: AwsOptions = {}): Provider {
  const make = options.secretsManager ?? (c => new SecretsManagerClient(c) as AwsClient)
  const concurrency = options.concurrency ?? 4

  async function resolve(references: Reference[], context: ProviderContext) {
    const client = make(config(context))
    const refs = references as SmRef[]
    const secrets: SecretStore = new Map()
    await readCurrent(client, refs, secrets)
    await readStaged(client, refs, concurrency, secrets)
    const out = new Map<string, Resolution>()
    for (const ref of refs) {
      const got = secrets.get(ref.stage === null ? ref.secretId : `${ref.secretId}@${ref.stage}`)!
      out.set(ref.raw, 'code' in got ? { ok: false, error: got } : finish(ref, got))
    }
    return out
  }

  async function describe(references: Reference[], context: ProviderContext) {
    const client = make(config(context))
    const refs = references as SmRef[]
    const out = new Map<string, Description>()
    const groups = groupBy(refs, r => r.secretId)
    await mapLimit([...groups.entries()], concurrency, async ([secretId, members]) => {
      const { stages, failure } = await readStages(client, secretId)
      for (const ref of members)
        out.set(
          ref.raw,
          failure ? { ok: false, error: failure } : describeStage(secretId, ref, stages!),
        )
    })
    return out
  }

  return {
    scheme: 'aws-sm',
    name: 'AWS Secrets Manager',
    resolve,
    describe,
    async doctor(context): Promise<DoctorCheck[]> {
      return doctorAws(context)
    },
  }
}

const SSM_BATCH = 10

type SsmFound<T> = Map<string, T>

/** The result of GetParameters for each name of a batch. */
async function getParameters(client: AwsClient, batch: string[], found: SsmFound<Resolution>) {
  try {
    const result = (await client.send(
      new GetParametersCommand({ Names: batch, WithDecryption: true }),
    )) as {
      Parameters?: { Name?: string; ARN?: string; Value?: string; Version?: number }[]
    }
    for (const name of batch) {
      const p = result.Parameters?.find(x => x.Name === name || x.ARN === name)
      found.set(
        name,
        p
          ? { ok: true, value: p.Value ?? '', version: String(p.Version ?? '') }
          : { ok: false, error: storeError('not_found', `parameter "${name}" is not found`) },
      )
    }
  } catch (error) {
    for (const name of batch)
      found.set(name, { ok: false, error: awsError(error, `ssm:GetParameters on ${name}`) })
  }
}

/** The versions of the parameters of a batch: DescribeParameters, all pages. */
async function readVersions(client: AwsClient, batch: string[]) {
  const seen = new Map<string, number>()
  let token: string | undefined
  do {
    const result = (await client.send(
      new DescribeParametersCommand({
        ParameterFilters: [{ Key: 'Name', Option: 'Equals', Values: batch }],
        MaxResults: 50,
        ...(token ? { NextToken: token } : {}),
      }),
    )) as { Parameters?: { Name?: string; Version?: number }[]; NextToken?: string }
    for (const p of result.Parameters ?? []) if (p.Name) seen.set(p.Name, p.Version ?? 0)
    token = result.NextToken
  } while (token)
  return seen
}

async function describeParameters(
  client: AwsClient,
  batch: string[],
  found: SsmFound<Description>,
) {
  try {
    const seen = await readVersions(client, batch)
    for (const name of batch)
      found.set(
        name,
        seen.has(name)
          ? { ok: true, version: String(seen.get(name)) }
          : { ok: false, error: storeError('not_found', `parameter "${name}" is not found`) },
      )
  } catch (error) {
    for (const name of batch)
      found.set(name, {
        ok: false,
        error: awsError(error, `ssm:DescribeParameters on ${name}`),
      })
  }
}

/** Runs `read` for each batch of 10 names, then maps each reference to its name. */
async function readBatches<T>(
  refs: SsmRef[],
  read: (batch: string[], found: SsmFound<T>) => Promise<void>,
) {
  const names = [...new Set(refs.map(r => r.name))]
  const found: SsmFound<T> = new Map()
  for (let i = 0; i < names.length; i += SSM_BATCH) await read(names.slice(i, i + SSM_BATCH), found)
  return new Map(refs.map(r => [r.raw, found.get(r.name)!]))
}

/** AWS SSM Parameter Store: `aws-ssm:///<parameter-name>`. */
export function awsSsm(options: AwsOptions = {}): Provider {
  const make = options.ssm ?? (c => new SSMClient(c) as AwsClient)

  async function resolve(references: Reference[], context: ProviderContext) {
    const client = make(config(context))
    return readBatches<Resolution>(references as SsmRef[], (batch, found) =>
      getParameters(client, batch, found),
    )
  }

  async function describe(references: Reference[], context: ProviderContext) {
    const client = make(config(context))
    return readBatches<Description>(references as SsmRef[], (batch, found) =>
      describeParameters(client, batch, found),
    )
  }

  return {
    scheme: 'aws-ssm',
    name: 'AWS SSM',
    resolve,
    describe,
    async doctor(context): Promise<DoctorCheck[]> {
      return doctorAws(context)
    },
  }
}

async function doctorAws(context: ProviderContext): Promise<DoctorCheck[]> {
  try {
    const { STSClient, GetCallerIdentityCommand } = await import('@aws-sdk/client-sts')
    const sts = new STSClient(config(context))
    const id = (await sts.send(new GetCallerIdentityCommand({}))) as { Arn?: string }
    return [{ ok: true, label: `AWS credentials: ${id.Arn ?? 'found'}` }]
  } catch (error) {
    const name = (error as { name?: string })?.name ?? 'Error'
    return [
      {
        ok: false,
        label: `AWS credentials: not found (${name})`,
        hint: 'Sign in with `aws sso login`, set AWS_PROFILE, or run with a role',
      },
    ]
  }
}

export const secretsManager: Provider = awsSecretsManager()
export const ssm: Provider = awsSsm()
