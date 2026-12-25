import { describe, expect, it } from 'vitest'

import { parseManifest, sourceOf } from '../src/manifest/index.js'

const E = 'version: 1\nenvironments:\n  local:\n    local: true\n  production:\n'
const K = (body: string) => `${E}keys:\n${body}`
const CASES: [string, string][] = [
  ['yaml error', 'a: [1'],
  ['not a map', '- a\n- b\n'],
  [
    'unknown top-level and bad version',
    'version: 2\nfoo: bar\nenvironments:\n  local:\nkeys:\n  A:\n    kind: public\n    local: x\n',
  ],
  ['environments not a map', 'version: 1\nenvironments: x\nkeys: y\n'],
  ['environments empty', 'version: 1\nenvironments: {}\nkeys: {}\n'],
  ['bad environment name', 'version: 1\nenvironments:\n  Bad:\n  ok:\nkeys: {}\n'],
  ['environment not a map', 'version: 1\nenvironments:\n  a: [x]\n  b: x\nkeys: {}\n'],
  [
    'environment fields',
    'version: 1\nenvironments:\n  a:\n    local: maybe\n    aws:\n      region: eu\n      profile: p\n    op:\n      account: me\n    vault:\n      address: a\n      namespace: n\n  b:\n    aws:\n      bad: x\n    op: x\n    vault:\n      address: [a]\n    other: 1\n  c: ""\nkeys: {}\n',
  ],
  [
    'environment local true',
    'version: 1\nenvironments:\n  a:\n    local: true\n  b:\n    local: false\nkeys: {}\n',
  ],
  ['keys not a map', `${E}keys: x\n`],
  [
    'key names and shapes',
    K(
      '  lower:\n    kind: public\n    production: x\n  B: x\n  C:\n    kind: bad\n    type: nope\n',
    ),
  ],
  ['key kind missing', K('  A:\n    production: x\n')],
  [
    'enum ok',
    K(
      '  A:\n    kind: public\n    type: enum\n    values: [a, b]\n    local: a\n    production: b\n',
    ),
  ],
  [
    'enum no values',
    K('  A:\n    kind: public\n    type: enum\n    local: a\n    production: b\n'),
  ],
  [
    'enum bad values',
    K(
      '  A:\n    kind: public\n    type: enum\n    values: [a, a]\n    local: a\n    production: b\n  B:\n    kind: public\n    type: enum\n    values: []\n    local: a\n    production: b\n  C:\n    kind: public\n    type: enum\n    values: x\n    local: a\n    production: b\n  D:\n    kind: public\n    type: enum\n    values: [[a]]\n    local: a\n    production: b\n',
    ),
  ],
  [
    'values on non-enum',
    K('  A:\n    kind: public\n    values: [a]\n    local: a\n    production: b\n'),
  ],
  [
    'optional and description',
    K(
      '  A:\n    kind: public\n    optional: true\n    description: hello\n  B:\n    kind: public\n    optional: maybe\n  C:\n    kind: public\n    description: [x]\n    optional: false\n    local: a\n    production: b\n',
    ),
  ],
  [
    'defaults',
    K(
      '  A:\n    kind: public\n    type: int\n    default: 8\n  B:\n    kind: public\n    type: int\n    default: x\n  C:\n    kind: secret\n    default: x\n  D:\n    kind: public\n    default: [a]\n  E:\n    kind: public\n    default:\n    local: a\n    production: b\n  F:\n    kind: public\n    type: nope\n    default: x\n  G:\n    kind: public\n    type: enum\n    values: [a, b]\n    default: c\n',
    ),
  ],
  [
    'values by env',
    K(
      '  A:\n    kind: secret\n    local: literal:x\n    production: op://v/i/f\n  B:\n    kind: secret\n    local: x\n    production: y\n  C:\n    kind: public\n    local: [a]\n    production: aws-ssm:///\n  D:\n    kind: public\n    local:\n    production: x\n    staging: x\n    other: y\n',
    ),
  ],
  [
    'values by env extra env',
    'version: 1\nenvironments:\n  local:\n    local: true\n  Bad:\n  prod:\nkeys:\n  A:\n    kind: public\n    local: a\n    Bad: b\n    prod: c\n',
  ],
  [
    'no value',
    K(
      '  A:\n    kind: public\n    local: a\n  B:\n    kind: public\n    optional: true\n  C:\n    kind: public\n    default: x\n',
    ),
  ],
  ['targets not map', `${E}keys: {}\ntargets: x\n`],
  [
    'targets ok',
    `${E}keys: {}\ntargets:\n  v:\n    type: vercel\n    project: p\n    team: t\n    token: env:T\n    environments:\n      production: prod\n    kinds: [public, server]\n  n:\n    type: netlify\n    site: s\n    account: a\n    token: op://v/i/f\n    environments:\n      local: dev\n  h:\n    type: heroku\n    token: env:H\n    environments:\n      local: x\n`,
  ],
  [
    'targets bad',
    `${E}keys: {}\ntargets:\n  a: x\n  b:\n    type: nope\n  c:\n    type: vercel\n    foo: x\n    team: [a]\n    token: literal\n    environments: {}\n    kinds: [x]\n  d:\n    type: github\n    repo: r\n    token: [a]\n    environments:\n      nope: x\n      local: [a]\n    kinds: x\n  e:\n    type: cloudflare\n    token: env:X\n    environments:\n      local: x\n`,
  ],
  [
    'live ok',
    `${E}keys: {}\ntargets:\n  v:\n    type: heroku\n    token: env:H\n    environments:\n      local: x\nlive:\n  publish: rails\n  url: https://x.test/a\n  token: env:T\n  interval: 5m\n  events: gcp-pubsub\n  sync_on_change: [v]\n`,
  ],
  ['live minimal', `${E}keys: {}\nlive:\n  publish: neon\n  url: ws://x\n`],
  [
    'live bad',
    `${E}keys: {}\nlive:\n  publish: x\n  url: ftp://x\n  token: literal\n  interval: soon\n  events: x\n  sync_on_change: [nope]\n  foo: 1\n`,
  ],
  [
    'live bad 2',
    `${E}keys: {}\nlive:\n  publish: [a]\n  token: [a]\n  interval: [a]\n  events: [a]\n  sync_on_change: x\n`,
  ],
  ['live not map', `${E}keys: {}\nlive: x\n`],
  [
    'live token ref',
    `${E}keys: {}\nlive:\n  publish: supabase\n  url: http://x\n  token: aws-ssm:///a\n  sync_on_change: []\n`,
  ],
  ['gen', `${E}keys: {}\ngen:\n  ts: a.ts\n  ruby: ""\n  python: [x]\n  other: x\n`],
  ['gen ok', `${E}keys: {}\ngen:\n  ts: a.ts\n  ruby: b.rb\n  python: c.py\n`],
  ['gen not map', `${E}keys: {}\ngen: x\n`],
  [
    'full',
    'version: 1\nenvironments:\n  local:\n    local: true\n  production:\n    aws:\n      region: us-east-1\nkeys:\n  DB:\n    kind: secret\n    production: aws-sm://db#url\n    local: ""\n  PORT:\n    kind: server\n    type: int\n    default: 8\n  MODE:\n    kind: public\n    type: enum\n    values: [a, b]\n    default: a\n    optional: true\n    description: Mode\n',
  ],
]

// The full result of parseManifest for each case: the errors with their order, or the model.
const EXPECTED: unknown[] = [
  {
    ok: false,
    errors: [
      {
        code: 'E000',
        path: '',
        message:
          'Flow sequence in block collection must be sufficiently indented and end with a ] at line 1, column 6',
      },
    ],
  },
  { ok: false, errors: [{ code: 'E003', path: '', message: 'till.yml is not a map' }] },
  {
    ok: false,
    errors: [
      { code: 'E002', path: 'foo', message: 'unknown top-level field "foo"' },
      { code: 'E001', path: 'version', message: 'version must be 1' },
    ],
  },
  {
    ok: false,
    errors: [
      { code: 'E003', path: 'environments', message: 'environments must be a map' },
      { code: 'E003', path: 'keys', message: 'keys must be a map' },
    ],
  },
  {
    ok: false,
    errors: [{ code: 'E012', path: 'environments', message: 'the manifest has no environment' }],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E010',
        path: 'environments.Bad',
        message: '"Bad" is not a valid environment name (lower case, digits, - and _)',
      },
    ],
  },
  {
    ok: false,
    errors: [
      { code: 'E011', path: 'environments.a', message: 'an environment must be a map' },
      { code: 'E011', path: 'environments.b', message: 'an environment must be a map' },
    ],
  },
  {
    ok: false,
    errors: [
      { code: 'E011', path: 'environments.a.local', message: 'local must be true or false' },
      { code: 'E011', path: 'environments.b.aws', message: 'aws takes only: region, profile' },
      { code: 'E011', path: 'environments.b.op', message: 'op takes only: account' },
      {
        code: 'E011',
        path: 'environments.b.vault',
        message: 'vault takes only: address, namespace',
      },
      { code: 'E011', path: 'environments.b.other', message: 'unknown environment field "other"' },
    ],
  },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'a', local: true },
        { name: 'b', local: false },
      ],
      keys: [],
      targets: [],
      gen: {},
    },
  },
  { ok: false, errors: [{ code: 'E003', path: 'keys', message: 'keys must be a map' }] },
  {
    ok: false,
    errors: [
      {
        code: 'E020',
        path: 'keys.lower',
        message: '"lower" is not a valid key name (upper case, digits and _)',
      },
      {
        code: 'E029',
        path: 'keys.lower.local',
        message:
          'lower has no value in local, and no default. Add a value, a default, or optional: true.',
      },
      { code: 'E021', path: 'keys.B', message: 'a key must be a map with a kind' },
      { code: 'E021', path: 'keys.C.kind', message: 'kind must be secret, server or public' },
      {
        code: 'E022',
        path: 'keys.C.type',
        message: 'type must be one of: string, int, number, bool, url, json, enum',
      },
    ],
  },
  {
    ok: false,
    errors: [
      { code: 'E021', path: 'keys.A.kind', message: 'kind must be secret, server or public' },
    ],
  },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [
        {
          name: 'A',
          kind: 'public',
          type: 'enum',
          optional: false,
          values_by_env: {
            local: { type: 'literal', value: 'a' },
            production: { type: 'literal', value: 'b' },
          },
          values: ['a', 'b'],
        },
      ],
      targets: [],
      gen: {},
    },
  },
  { ok: false, errors: [{ code: 'E023', path: 'keys.A.values', message: 'an enum needs values' }] },
  {
    ok: false,
    errors: [
      { code: 'E023', path: 'keys.A.values', message: 'an enum needs a list of unique strings' },
      { code: 'E023', path: 'keys.B.values', message: 'an enum needs a list of unique strings' },
      { code: 'E023', path: 'keys.C.values', message: 'an enum needs a list of unique strings' },
      { code: 'E023', path: 'keys.D.values', message: 'an enum needs a list of unique strings' },
    ],
  },
  {
    ok: false,
    errors: [{ code: 'E024', path: 'keys.A.values', message: 'values is only for an enum key' }],
  },
  {
    ok: false,
    errors: [
      { code: 'E027', path: 'keys.B.optional', message: 'optional must be true or false' },
      {
        code: 'E029',
        path: 'keys.B.local',
        message:
          'B has no value in local, and no default. Add a value, a default, or optional: true.',
      },
      {
        code: 'E029',
        path: 'keys.B.production',
        message:
          'B has no value in production, and no default. Add a value, a default, or optional: true.',
      },
    ],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E025',
        path: 'keys.B.default',
        message: 'the default is not valid: type int: the value is not an integer',
      },
      {
        code: 'E031',
        path: 'keys.C.default',
        message: 'a secret key cannot have a default: put the value in a store',
      },
      { code: 'E025', path: 'keys.D.default', message: 'the default must be a scalar' },
      {
        code: 'E022',
        path: 'keys.F.type',
        message: 'type must be one of: string, int, number, bool, url, json, enum',
      },
      {
        code: 'E025',
        path: 'keys.G.default',
        message: 'the default is not valid: type enum: the value is not one of: a, b',
      },
    ],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E026',
        path: 'keys.B.production',
        message:
          'a secret value cannot be a literal in "production": "production" is not local. Put the value in a store and use a reference.',
      },
      { code: 'E028', path: 'keys.C.local', message: 'a value must be a reference or a literal' },
      {
        code: 'E028',
        path: 'keys.C.production',
        message: 'an aws-ssm:// reference has the form aws-ssm:///<parameter-name>',
      },
      {
        code: 'E027',
        path: 'keys.D.staging',
        message: '"staging" is not a key field or an environment',
      },
      {
        code: 'E027',
        path: 'keys.D.other',
        message: '"other" is not a key field or an environment',
      },
    ],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E010',
        path: 'environments.Bad',
        message: '"Bad" is not a valid environment name (lower case, digits, - and _)',
      },
    ],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E029',
        path: 'keys.A.production',
        message:
          'A has no value in production, and no default. Add a value, a default, or optional: true.',
      },
    ],
  },
  { ok: false, errors: [{ code: 'E040', path: 'targets', message: 'targets must be a map' }] },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [],
      targets: [
        {
          name: 'v',
          type: 'vercel',
          token: 'env:T',
          environments: { production: 'prod' },
          kinds: ['public', 'server'],
          options: { project: 'p', team: 't' },
        },
        {
          name: 'n',
          type: 'netlify',
          token: 'op://v/i/f',
          environments: { local: 'dev' },
          kinds: ['secret', 'server', 'public'],
          options: { site: 's', account: 'a' },
        },
        {
          name: 'h',
          type: 'heroku',
          token: 'env:H',
          environments: { local: 'x' },
          kinds: ['secret', 'server', 'public'],
          options: {},
        },
      ],
      gen: {},
    },
  },
  {
    ok: false,
    errors: [
      { code: 'E040', path: 'targets.a', message: 'a target must be a map' },
      {
        code: 'E040',
        path: 'targets.b.type',
        message: 'type must be one of: vercel, netlify, heroku, render, fly, github, cloudflare',
      },
      { code: 'E040', path: 'targets.c.foo', message: 'unknown vercel target field "foo"' },
      { code: 'E040', path: 'targets.c.team', message: 'team must be text' },
      { code: 'E040', path: 'targets.c.project', message: 'a vercel target needs project' },
      {
        code: 'E040',
        path: 'targets.c.token',
        message: 'the token must be a reference or env:NAME, never a literal',
      },
      {
        code: 'E040',
        path: 'targets.c.environments',
        message: 'a target needs environments: a map of manifest environment to target environment',
      },
      {
        code: 'E040',
        path: 'targets.c.kinds',
        message: 'kinds must be a list of secret, server and public',
      },
      {
        code: 'E040',
        path: 'targets.d.token',
        message: 'a target needs a token: a reference or env:NAME',
      },
      {
        code: 'E040',
        path: 'targets.d.environments.nope',
        message: '"nope" is not an environment of the manifest',
      },
      {
        code: 'E040',
        path: 'targets.d.environments.local',
        message: 'the target environment must be text',
      },
      {
        code: 'E040',
        path: 'targets.d.kinds',
        message: 'kinds must be a list of secret, server and public',
      },
      { code: 'E040', path: 'targets.e.account', message: 'a cloudflare target needs account' },
    ],
  },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [],
      targets: [
        {
          name: 'v',
          type: 'heroku',
          token: 'env:H',
          environments: { local: 'x' },
          kinds: ['secret', 'server', 'public'],
          options: {},
        },
      ],
      live: {
        publish: 'rails',
        url: 'https://x.test/a',
        token: 'env:T',
        interval: 300000,
        events: 'gcp-pubsub',
        syncOnChange: ['v'],
      },
      gen: {},
    },
  },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [],
      targets: [],
      live: { publish: 'neon', url: 'ws://x', interval: 60000, syncOnChange: [] },
      gen: {},
    },
  },
  {
    ok: false,
    errors: [
      { code: 'E050', path: 'live.foo', message: 'unknown live field "foo"' },
      {
        code: 'E050',
        path: 'live.publish',
        message: 'publish must be one of: dovetail-server, rails, supabase, neon',
      },
      { code: 'E050', path: 'live.url', message: 'url must be a ws, wss, http or https URL' },
      { code: 'E050', path: 'live.token', message: 'the token must be a reference or env:NAME' },
      {
        code: 'E050',
        path: 'live.interval',
        message: 'interval must be a number and a unit, for example 60s',
      },
      {
        code: 'E050',
        path: 'live.events',
        message: 'events must be one of: aws-eventbridge, gcp-pubsub, azure-event-grid',
      },
      { code: 'E050', path: 'live.sync_on_change', message: '"nope" is not a target' },
    ],
  },
  {
    ok: false,
    errors: [
      {
        code: 'E050',
        path: 'live.publish',
        message: 'publish must be one of: dovetail-server, rails, supabase, neon',
      },
      { code: 'E050', path: 'live.url', message: 'url must be a ws, wss, http or https URL' },
      { code: 'E050', path: 'live.token', message: 'the token must be a reference or env:NAME' },
      {
        code: 'E050',
        path: 'live.interval',
        message: 'interval must be a number and a unit, for example 60s',
      },
      {
        code: 'E050',
        path: 'live.events',
        message: 'events must be one of: aws-eventbridge, gcp-pubsub, azure-event-grid',
      },
      {
        code: 'E050',
        path: 'live.sync_on_change',
        message: 'sync_on_change must be a list of target names',
      },
    ],
  },
  { ok: false, errors: [{ code: 'E050', path: 'live', message: 'live must be a map' }] },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [],
      targets: [],
      live: {
        publish: 'supabase',
        url: 'http://x',
        token: 'aws-ssm:///a',
        interval: 60000,
        syncOnChange: [],
      },
      gen: {},
    },
  },
  {
    ok: false,
    errors: [
      { code: 'E060', path: 'gen.ruby', message: 'a gen path must be text' },
      { code: 'E060', path: 'gen.python', message: 'a gen path must be text' },
      { code: 'E060', path: 'gen.other', message: 'gen takes only: ts, ruby, python' },
    ],
  },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false },
      ],
      keys: [],
      targets: [],
      gen: { ts: 'a.ts', ruby: 'b.rb', python: 'c.py' },
    },
  },
  { ok: false, errors: [{ code: 'E060', path: 'gen', message: 'gen must be a map' }] },
  {
    ok: true,
    errors: [],
    manifest: {
      version: 1,
      environments: [
        { name: 'local', local: true },
        { name: 'production', local: false, aws: { region: 'us-east-1' } },
      ],
      keys: [
        {
          name: 'DB',
          kind: 'secret',
          type: 'string',
          optional: false,
          values_by_env: {
            production: {
              type: 'reference',
              reference: {
                scheme: 'aws-sm',
                secretId: 'db',
                jsonKey: 'url',
                stage: null,
                raw: 'aws-sm://db#url',
              },
            },
            local: { type: 'literal', value: '' },
          },
        },
        {
          name: 'PORT',
          kind: 'server',
          type: 'int',
          optional: false,
          values_by_env: {},
          default: '8',
        },
        {
          name: 'MODE',
          kind: 'public',
          type: 'enum',
          optional: true,
          values_by_env: {},
          values: ['a', 'b'],
          description: 'Mode',
          default: 'a',
        },
      ],
      targets: [],
      gen: {},
    },
  },
]

describe('parseManifest, the whole result', () => {
  it('has one expected result for each case', () => {
    expect(EXPECTED).toHaveLength(CASES.length)
  })
  it.each(CASES.map(([name, yaml], i) => [name, yaml, i] as const))('%s', (_, yaml, i) => {
    expect(JSON.parse(JSON.stringify(parseManifest(yaml)))).toEqual(EXPECTED[i])
  })
})

describe('parseManifest, the values that are not there', () => {
  const problems = (yaml: string) => parseManifest(yaml).errors.map(e => `${e.code} ${e.path}`)

  it('reads a field with no value as not there', () => {
    // An explicit YAML key (`? field`) with no value is null.
    expect(problems(K('  A:\n    kind: public\n    local: x\n    ? production\n'))).toEqual([
      'E029 keys.A.production',
    ])
    expect(problems(K('  A:\n    kind: public\n    local: x\n    ? default\n'))).toEqual([
      'E029 keys.A.production',
    ])
  })

  it('does not check a value of an environment that is not valid', () => {
    const yaml =
      'version: 1\nenvironments:\n  Bad: {}\nkeys:\n  A:\n    kind: secret\n    Bad: [x]\n'
    expect(problems(yaml)).toEqual(['E010 environments.Bad'])
  })

  it('gives both errors for a bad type with values', () => {
    const yaml = K('  A:\n    kind: public\n    type: no\n    values: [a]\n    default: a\n')
    expect(problems(yaml)).toEqual(['E022 keys.A.type', 'E024 keys.A.values'])
  })

  it('has no field for an option that is not in till.yml', () => {
    const result = parseManifest(K('  A:\n    kind: public\n    optional: true\n'))
    expect(result.ok && Object.keys(result.manifest.keys[0]!)).toEqual([
      'name',
      'kind',
      'type',
      'optional',
      'values_by_env',
    ])
  })
})

describe('parseManifest, a file that is not YAML', () => {
  const secret = (value: string) =>
    parseManifest(K(`  A:\n    kind: secret\n    local: ${value}\n`)).errors

  it('never shows the text of the file: a line can hold a secret', () => {
    const values = [
      '"sk_live_x',
      '|sk_live_x',
      '@sk_live_x',
      '"a" sk_live_x',
      '"\\qsk_live_x"',
      '"\\U5k_live_x"',
      '{sk_live_x',
      '[sk_live_x',
      'x: sk_live_x: y',
      'x\n sk_live_x',
      'x\n    local: sk_live_x',
      '*sk_live_x',
      '!sk_live_x!',
    ]
    for (const value of values) {
      const errors = secret(value)
      expect(errors.length, value).toBeGreaterThan(0)
      expect(new Set(errors.map(e => e.code)), value).toEqual(new Set(['E000']))
      expect(JSON.stringify(errors), value).not.toMatch(/k_live|sk_|5k/)
    }
  })

  it('says what is wrong, and where', () => {
    const message = (value: string) => secret(value).map(e => e.message)
    expect(message('|sk_live_x')).toEqual([
      'Block scalar header includes extra characters at line 9, column 13',
    ])
    expect(message('"\\qsk_live_x"')).toEqual(['Invalid escape sequence at line 9, column 13'])
    expect(message('{a b: [1 2: 3}')[0]).toMatch(/ at line \d+, column \d+$/)
    expect(message('*sk_live_x')).toEqual([
      'Unresolved alias (the anchor must be set before the alias)',
    ])
  })
})

describe('parseManifest, a name of Object.prototype', () => {
  const problems = (yaml: string) => parseManifest(yaml).errors.map(e => `${e.code} ${e.path}`)

  it('is not a field of an environment', () => {
    for (const value of ['x', '{ a: b }'])
      expect(
        problems(`version: 1\nenvironments:\n  a:\n    constructor: ${value}\nkeys: {}\n`),
      ).toEqual(['E011 environments.a.constructor'])
  })

  it('is not a target', () => {
    const live = `live:\n  publish: neon\n  url: ws://x\n  sync_on_change: [toString]\n`
    const targets = 'targets:\n  h: { type: heroku, token: env:T, environments: { local: a } }\n'
    expect(problems(`${E}keys: {}\n${targets}${live}`)).toEqual(['E050 live.sync_on_change'])
  })

  it('can be the name of an environment', () => {
    const yaml = 'version: 1\nenvironments:\n  constructor: {}\nkeys:\n  A:\n    kind: public\n'
    expect(problems(yaml)).toEqual(['E029 keys.A.constructor'])
    const result = parseManifest(`${yaml}    default: x\n`)
    expect(result.ok && sourceOf(result.manifest.keys[0]!, 'constructor')).toEqual({
      type: 'default',
      value: 'x',
    })
  })
})
