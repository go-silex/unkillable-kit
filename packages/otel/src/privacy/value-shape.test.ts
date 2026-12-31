import { describe, expect, it } from 'vitest'
import { createOtelIngestApp } from '../hono'
import { createOtelTestDb, logsRequest, metricsRequest, ORG_A, ORG_B, str } from '../otel.fixture'
import { parseOtlpMetricsRequest } from '../otlp-metrics'
import { parseOtlpLogsRequest } from '../otlp-parser'
import { createOtelIngestKey, listOtelEvents, upsertOtelOrgSettings } from '../repos'
import type { NewOtelEventRow } from '../repos/rows'
import type { OtlpKeyValueInput } from '../sanitize'
import { defineTextMetadata, type TextMetadata } from './text-metadata'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
const TEXT = 'canary free phrase'
/** Synthetic credential, in the shape of an ingest key. */
const SECRET = `otlp_${'0a'.repeat(24)}`

const object = (key: string, members: OtlpKeyValueInput[]): OtlpKeyValueInput => ({
  key,
  value: { kvlistValue: { values: members } },
})
const array = (key: string, ...items: string[]): OtlpKeyValueInput => ({
  key,
  value: { arrayValue: { values: items.map((stringValue) => ({ stringValue })) } },
})

interface Options {
  captureContent?: boolean
  textMetadata?: TextMetadata
  maxAttributesBytes?: number
}

function parseLog(attributes: OtlpKeyValueInput[], options: Options = {}) {
  const { events } = parseOtlpLogsRequest(logsRequest([{ attributes }]), {
    orgId: ORG_A,
    receivedAt: T0,
    captureContent: false,
    ...options,
  })
  const row = events[0] as NewOtelEventRow
  return { row, attributes: JSON.parse(row.attributesJson) as Record<string, unknown> }
}

const stored = (attributes: OtlpKeyValueInput[], options?: Options) =>
  parseLog(attributes, options).attributes

describe('shape of refused values with capture off', () => {
  it('keeps an emptied object or array under a recognized name, without its text', () => {
    for (const key of ['session.id', 'model', 'cost_usd', 'status', 'error.type', 'Model']) {
      const forms: [OtlpKeyValueInput, unknown][] = [
        [object(key, [str('note', TEXT)]), {}],
        [array(key, TEXT), []],
        [str(key, JSON.stringify({ note: TEXT })), {}],
        [str(key, JSON.stringify([TEXT, [TEXT], { note: TEXT }])), []],
        [str(key, JSON.stringify({ note: TEXT, tries: 2 })), { tries: 2 }],
      ]
      for (const [attribute, expected] of forms) {
        expect(stored([attribute])).toEqual({ [key]: expected })
      }
      // Below the top level, which readers and rules do not look at, an emptied value is removed.
      for (const attribute of [object(key, [str('note', TEXT)]), array(key, TEXT)]) {
        expect(stored([object('context', [attribute])])).toEqual({})
      }
    }
    const { row } = parseLog([array('session.id', TEXT), array('model', TEXT)])
    expect(row).toMatchObject({ sessionId: null, model: null })
  })

  it('still removes emptied containers under other names, content and credentials', () => {
    const removed = ['note', 'error_reason', 'body', 'prompt', 'shell.command', 'api_key']
    for (const key of removed) {
      expect(stored([object(key, [str('note', TEXT)])])).toEqual({})
      expect(stored([array(key, TEXT)])).toEqual({})
    }
  })

  it('marks a declared name holding a container instead of emptying it', () => {
    const textMetadata = defineTextMetadata({ 'app.request': 'identifier' })
    expect(stored([array('app.request', TEXT)], { textMetadata })).toEqual({
      'app.request': '[redacted]',
    })
    expect(stored([str('note', TEXT)], { textMetadata })).toEqual({})
  })

  it('applies to metric points', () => {
    const point = {
      asInt: '1',
      attributes: [array('model', TEXT), str('status_code', TEXT), str('note', TEXT)],
    }
    const { metrics } = parseOtlpMetricsRequest(
      metricsRequest([{ name: 'calls', gauge: { dataPoints: [point] } }]),
      { orgId: ORG_A, receivedAt: T0, captureContent: false },
    )
    expect(JSON.parse(metrics[0]?.attributesJson ?? '')).toEqual({
      model: [],
      status_code: '[redacted]',
    })
  })
})

describe('failure signals with capture off', () => {
  const textMetadata = defineTextMetadata({
    error_reason: ['timeout', 'quota'],
    upstream_status_code: ['unset'],
  })

  it('marks refused text under a recognized or declared name', () => {
    for (const key of ['http.response.status_code', 'upstream_status_code', 'error_reason']) {
      const kept = (text: string) => stored([str(key, text)], { textMetadata })
      expect(kept('500 Internal')).toEqual({ [key]: '[redacted]' })
      // A short refused text leaves a shorter marker, never an empty or numeric status.
      expect(kept('ko')).toEqual({ [key]: '[r' })
      expect(kept('?')).toEqual({ [key]: '[' })
      for (const text of ['200', '0', 'false', '', ' ']) expect(kept(text)).toEqual({ [key]: text })
    }
    expect(stored([str('error_reason', 'quota')], { textMetadata })).toEqual({
      error_reason: 'quota',
    })
  })

  it('keeps no undeclared name for a refused value, whatever the name holds', () => {
    const names = [
      'error_reason',
      'upstream_status_code',
      'error:{"note":"canary"}',
      'canary-free-phrase-error',
      'canary.status_code',
      `error: ${TEXT}`,
    ]
    for (const key of names) {
      expect(stored([str(key, TEXT)])).toEqual({})
      expect(stored([array(key, TEXT)])).toEqual({})
      expect(stored([object(key, [str('note', TEXT)])])).toEqual({})
    }
    expect(stored([object('error:{"note":"canary"}.error', [str('command', TEXT)])])).toEqual({})
  })

  it('leaves valid counters, flags and codes as sent, and neutral text without a trace', () => {
    const texts = { error_count: '0', has_error: 'false', 'upstream.status_code': '503' }
    const values = { error_total: 0, retry_error: false, 'proxy.status_code': 200 }
    const attributes: OtlpKeyValueInput[] = [
      ...Object.entries(texts).map(([key, value]) => str(key, value)),
      { key: 'error_total', value: { intValue: '0' } },
      { key: 'retry_error', value: { boolValue: false } },
      { key: 'proxy.status_code', value: { intValue: '200' } },
      str('status_code_text', TEXT),
      str('note', TEXT),
    ]
    expect(stored(attributes)).toEqual({ ...texts, ...values })
  })
})

describe('credentials in attribute names with capture off', () => {
  const options = { orgId: ORG_A, receivedAt: T0, captureContent: false }
  const named = (key: string): OtlpKeyValueInput[] => [
    str(`export.error.${key}`, TEXT),
    str(key, '42'),
    { key: `${key}.count`, value: { intValue: '3' } },
    object(key, [array('model', TEXT)]),
    object('context', [{ key, value: { boolValue: true } }]),
    object('error', [str(key, TEXT), str('code', '504')]),
    { key: ` ${key} `, value: { intValue: '3' } },
    str('details', JSON.stringify({ [` ${key}`]: 3, deep: [{ [key]: true }] })),
  ]

  it('drops the attribute at every depth, on logs, resources and metric points', () => {
    for (const key of [SECRET, `sk_${'a1'.repeat(10)}`, 'password=hunter']) {
      const attributes = named(key)
      for (const request of [logsRequest([{ attributes }]), logsRequest([{}], attributes)]) {
        const { events } = parseOtlpLogsRequest(request, options)
        expect(JSON.parse(events[0]?.attributesJson ?? '')).toEqual({ error: { code: '504' } })
      }
      const { metrics } = parseOtlpMetricsRequest(
        metricsRequest([{ name: 'calls', gauge: { dataPoints: [{ asInt: '1', attributes }] } }]),
        options,
      )
      expect(JSON.parse(metrics[0]?.attributesJson ?? '')).toEqual({ error: { code: '504' } })
    }
  })

  it('leaves capture on unchanged', () => {
    const attributes = stored([str(SECRET, '42')], { captureContent: true })
    expect(attributes).toEqual({ [SECRET]: '42' })
  })
})

describe('declared identifier length', () => {
  const textMetadata = defineTextMetadata({
    'app.id': 'identifier',
    'app.ids': { list: 'identifier' },
    'app.mode': ['x'.repeat(128)],
  })
  const accepted = (key: string, text: string) =>
    stored([str(key, text)], { textMetadata })[key] === text

  it('accepts 192 characters for one identifier and 128 everywhere else', () => {
    const lengths = [128, 129, 192, 193]
    const accepts = (key: string) => lengths.map((length) => accepted(key, 'x'.repeat(length)))
    expect(accepts('app.id')).toEqual([true, true, true, false])
    for (const key of ['app.ids', 'app.mode', 'type', 'status']) {
      expect(accepts(key)).toEqual([true, false, false, false])
    }
    expect(accepted('app.ids', `${'x'.repeat(128)},${'y'.repeat(128)}`)).toBe(true)
    expect(accepted('app.ids', `a,${'y'.repeat(129)}`)).toBe(false)
    expect(() => defineTextMetadata({ 'app.mode': ['x'.repeat(129)] })).toThrow(TypeError)
    expect(stored([str('app.other', 'x'.repeat(192))], { textMetadata })).toEqual({})
  })

  it('refuses the same characters at any length', () => {
    for (const char of [' ', '"', '{', '}', ',', '\n', '=', '\u00e9']) {
      for (const head of [1, 150, 191]) {
        expect(accepted('app.id', 'x'.repeat(head) + char), JSON.stringify(char)).toBe(false)
      }
    }
    expect(accepted('app.id', `-${'x'.repeat(150)}`)).toBe(false)
    expect(accepted('app.id', `a_.:/@+[]-${'9'.repeat(182)}`)).toBe(true)
  })

  it('keeps the row within its cap, with the same attributes in both capture modes', () => {
    const names = Array.from({ length: 64 }, (_, i) => `app.key${i}`)
    const declared = defineTextMetadata(
      Object.fromEntries(names.map((name) => [name, 'identifier' as const])),
    )
    const attributes = [
      str('model', JSON.stringify([TEXT])),
      str('error.message', '\u20ac'.repeat(40)),
      str('kit.runtime', '\u20ac'.repeat(100)),
      ...names.map((name) => str(name, 'x'.repeat(192))),
    ]
    const whole = stored(attributes, { textMetadata: declared })
    expect(names.every((name) => whole[name] === 'x'.repeat(192))).toBe(true)
    for (let cap = 60; cap <= 14_000; cap += 97) {
      const at = (captureContent: boolean) =>
        parseLog(attributes, { captureContent, textMetadata: declared, maxAttributesBytes: cap })
      const off = at(false)
      expect(new TextEncoder().encode(off.row.attributesJson).length).toBeLessThanOrEqual(cap)
      expect(Object.keys(off.attributes)).toEqual(Object.keys(at(true).attributes))
    }
  })
})

describe('selection rules over refused values', () => {
  const textMetadata = defineTextMetadata({
    'app.request': 'identifier',
    error_reason: ['timeout'],
    'upstream.status_code': ['unset'],
  })

  /** Strict reader: each name is absent or valid, and an event that shows a failure is refused. */
  function isClean(row: Readonly<NewOtelEventRow>): boolean {
    const attributes = JSON.parse(row.attributesJson) as Record<string, unknown>
    const isId = (value: unknown) =>
      value === undefined || (typeof value === 'string' && /^[\w-]{1,192}$/.test(value))
    return (
      isId(attributes['session.id']) &&
      isId(attributes['app.request']) &&
      !Object.keys(attributes).some((key) => /error|status_code$/.test(key))
    )
  }

  const RECORDS: Record<string, OtlpKeyValueInput[]> = {
    absent: [str('note', TEXT)],
    valid: [str('session.id', 's-1'), str('app.request', 'r'.repeat(192))],
    objectSession: [object('session.id', [str('note', TEXT)])],
    arraySession: [array('session.id', TEXT)],
    longRequest: [str('app.request', 'r'.repeat(193))],
    errorReason: [str('error_reason', TEXT)],
    badStatus: [str('upstream.status_code', '500 Internal')],
    secretName: [str(`export.error.${SECRET}`, TEXT), str('error_reason', TEXT)],
  }

  async function ingest(captureContent: boolean) {
    const d1 = await createOtelTestDb()
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent, nowMs: T0 })
    const seen: Record<string, string> = {}
    const app = createOtelIngestApp({
      getDb: () => d1,
      now: () => T0,
      textMetadata,
      select: {
        logs: (row) => {
          expect(row.orgId).toBe(ORG_A)
          seen[row.eventName] = row.attributesJson
          return isClean(row)
        },
      },
    })
    const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
    const records = Object.entries(RECORDS).map(([name, attributes]) => ({
      attributes: [str('event.name', name), ...attributes],
    }))
    const response = await app.request('/v1/logs', {
      method: 'POST',
      headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(logsRequest(records)),
    })
    expect(response.status).toBe(200)
    const kept = (await listOtelEvents(d1, { orgId: ORG_A })).items.map((event) => event.eventName)
    expect((await listOtelEvents(d1, { orgId: ORG_B })).items).toEqual([])
    return { seen, kept: kept.sort() }
  }

  it('gives the same decisions with capture off as with capture on, and never the text', async () => {
    const off = await ingest(false)
    const on = await ingest(true)
    expect(off.kept).toEqual(['absent', 'valid'])
    expect(on.kept).toEqual(off.kept)
    expect(Object.keys(off.seen)).toEqual(Object.keys(RECORDS))
    expect(JSON.stringify(off.seen)).not.toMatch(/canary|Internal|otlp_/)
    expect(JSON.parse(on.seen.objectSession ?? '')).toMatchObject({ 'session.id': { note: TEXT } })
    expect(JSON.parse(on.seen.badStatus ?? '')).toMatchObject({
      'upstream.status_code': '500 Internal',
    })
  })
})
