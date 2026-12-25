import { describe, expect, it } from 'vitest'

import { chooseEnvironment, parseManifest } from '../src/manifest/index.js'
import type { ManifestModel } from '../src/manifest/index.js'
import { groupBy, jsonField, mapLimit, typeFor } from '../src/index.js'

describe('jsonField', () => {
  const field = (text: string, key: string) => jsonField(text, key, 'secret "s"')
  const notObject = {
    ok: false,
    error: { code: 'invalid', message: 'secret "s" is not a JSON object, so #a cannot be read' },
  }

  it('reads one field, and gives a value that is not a string as JSON', () => {
    expect(field('{"a":"x"}', 'a')).toEqual({ ok: true, value: 'x', version: '' })
    expect(field('{"a":{"b":1}}', 'a')).toEqual({ ok: true, value: '{"b":1}', version: '' })
    expect(field('{"a":null}', 'a')).toEqual({ ok: true, value: 'null', version: '' })
  })

  it('names the place and the field, and never the text', () => {
    for (const text of ['sk_live_x', '[1]', 'null', '"sk_live_x"'])
      expect(field(text, 'a'), text).toEqual(notObject)
    expect(field('{"b":"sk_live_x"}', 'a')).toEqual({
      ok: false,
      error: { code: 'not_found', message: 'secret "s" has no field "a"' },
    })
  })
})

describe('jsonField with a name of Object.prototype', () => {
  it('reads only the fields of the JSON object', () => {
    for (const key of ['constructor', 'toString', '__proto__'])
      expect(jsonField('{"a":"x"}', key, 'secret "s"'), key).toEqual({
        ok: false,
        error: { code: 'not_found', message: `secret "s" has no field "${key}"` },
      })
    expect(jsonField('{"__proto__":"x"}', '__proto__', '')).toMatchObject({ value: 'x' })
  })
})

describe('mapLimit and groupBy', () => {
  it('runs at most `limit` calls at a time, and keeps the order', async () => {
    let running = 0
    let most = 0
    const out = await mapLimit([3, 1, 2], 2, async n => {
      most = Math.max(most, ++running)
      await new Promise(resolve => setTimeout(resolve, n))
      running--
      return n * 10
    })
    expect(out).toEqual([30, 10, 20])
    expect(most).toBe(2)
    expect(await mapLimit([], 2, async n => n)).toEqual([])
  })

  it('groups in first-seen order', () => {
    expect([...groupBy(['b1', 'a1', 'b2'], x => x[0]!)]).toEqual([
      ['b', ['b1', 'b2']],
      ['a', ['a1']],
    ])
  })
})

describe('typeFor', () => {
  it('gives the type of each name', () => {
    const names = ['string', 'int', 'number', 'bool', 'url', 'json', 'enum'] as const
    expect(names.map(name => typeFor(name).name)).toEqual(names)
    expect(typeFor('int')).toBe(typeFor('int'))
    expect(typeFor('enum', ['a']).values).toEqual(['a'])
    expect(typeFor('enum').values).toEqual([])
    for (const name of ['constructor', '__proto__', 'x'])
      expect(typeFor(name as 'int')).toBeUndefined()
  })
})

describe('chooseEnvironment', () => {
  const manifest = (yaml: string) =>
    (
      parseManifest(`version: 1\nenvironments:\n${yaml}\nkeys: {}\n`) as {
        manifest: ManifestModel
      }
    ).manifest
  const two = manifest('  prod: {}\n  dev: { local: true }\n  test: { local: true }')

  it('takes the option, then TILL_ENV, then the first local environment', () => {
    const chosen = (option?: string, envVar?: string) => {
      const result = chooseEnvironment(two, option, envVar)
      return result.ok ? [result.environment.name, result.how] : result.error
    }
    expect(chosen('prod', 'test')).toEqual(['prod', 'option'])
    expect(chosen(undefined, 'test')).toEqual(['test', 'TILL_ENV'])
    expect(chosen(undefined, '')).toEqual(['dev', 'default'])
    expect(chosen('')).toEqual(['dev', 'default'])
    expect(chosen()).toEqual(['dev', 'default'])
    expect(chosen('nope', 'test')).toBe(
      'unknown environment "nope". The environments are: prod, dev, test',
    )
  })

  it('says what to do when no environment is local', () => {
    expect(chooseEnvironment(manifest('  prod: {}'), undefined, undefined)).toEqual({
      ok: false,
      error: 'no environment: use -e <name> or set TILL_ENV. No environment is local.',
    })
  })
})
