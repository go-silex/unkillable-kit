import { describe, expect, it } from 'vitest'
import {
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
  sampledByRatio,
} from './trace-context'

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const SPAN = '00f067aa0ba902b7'

describe('fresh identifiers', () => {
  it('are lowercase hex of the right length, nonzero and distinct', () => {
    const traces = Array.from({ length: 50 }, newTraceId)
    const spans = Array.from({ length: 50 }, newSpanId)
    for (const id of traces) expect(id).toMatch(/^[0-9a-f]{32}$/)
    for (const id of spans) expect(id).toMatch(/^[0-9a-f]{16}$/)
    for (const id of [...traces, ...spans]) expect(id).not.toMatch(/^0+$/)
    expect(new Set(traces).size).toBe(50)
    expect(new Set(spans).size).toBe(50)
  })
})

describe('parseTraceparent', () => {
  it('accepts a valid version 00 header whatever the sampled flag', () => {
    const expected = { traceId: TRACE, parentSpanId: SPAN }
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-01`)).toEqual(expected)
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-00`)).toEqual(expected)
  })

  it('accepts a future version with trailing data', () => {
    expect(parseTraceparent(`01-${TRACE}-${SPAN}-01-extra-data`)).toEqual({
      traceId: TRACE,
      parentSpanId: SPAN,
    })
    expect(parseTraceparent(`cc-${TRACE}-${SPAN}-01`)).toEqual({
      traceId: TRACE,
      parentSpanId: SPAN,
    })
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['uppercase trace id', `00-${TRACE.toUpperCase()}-${SPAN}-01`],
    ['uppercase span id', `00-${TRACE}-${SPAN.toUpperCase()}-01`],
    ['uppercase version', `0A-${TRACE}-${SPAN}-01`],
    ['version ff', `ff-${TRACE}-${SPAN}-01`],
    ['version 00 with suffix', `00-${TRACE}-${SPAN}-01-extra`],
    ['zero trace id', `00-${'0'.repeat(32)}-${SPAN}-01`],
    ['zero span id', `00-${TRACE}-${'0'.repeat(16)}-01`],
    ['short trace id', `00-${TRACE.slice(1)}-${SPAN}-01`],
    ['long span id', `00-${TRACE}-${SPAN}0-01`],
    ['short flags', `00-${TRACE}-${SPAN}-1`],
    ['missing flags', `00-${TRACE}-${SPAN}`],
    ['non hex', `00-${'g'.repeat(32)}-${SPAN}-01`],
    ['leading space', ` 00-${TRACE}-${SPAN}-01`],
    ['comma combined duplicates', `00-${TRACE}-${SPAN}-01, 00-${TRACE}-${SPAN}-01`],
    ['future version with bad suffix separator', `01-${TRACE}-${SPAN}-01x`],
  ])('rejects %s', (_name, value) => {
    expect(parseTraceparent(value as string | null | undefined)).toBeNull()
  })

  it('rejects an oversized header even when its prefix is valid', () => {
    expect(parseTraceparent(`01-${TRACE}-${SPAN}-01-${'a'.repeat(300)}`)).toBeNull()
  })

  it('round-trips what formatTraceparent writes', () => {
    const header = formatTraceparent({ traceId: TRACE, spanId: SPAN }, true)
    expect(header).toBe(`00-${TRACE}-${SPAN}-01`)
    expect(formatTraceparent({ traceId: TRACE, spanId: SPAN }, false)).toBe(
      `00-${TRACE}-${SPAN}-00`,
    )
    expect(parseTraceparent(header)).toEqual({ traceId: TRACE, parentSpanId: SPAN })
  })
})

describe('sampledByRatio', () => {
  const at = (low: number) => `${'a'.repeat(24)}${low.toString(16).padStart(8, '0')}`

  it('never samples at 0 and always at 1', () => {
    expect(sampledByRatio(at(0), 0)).toBe(false)
    expect(sampledByRatio(at(0xffff_ffff), 1)).toBe(true)
    expect(sampledByRatio(at(0), 1)).toBe(true)
  })

  it('compares the last 32 bits with the ratio threshold', () => {
    expect(sampledByRatio(at(0x7fff_ffff), 0.5)).toBe(true)
    expect(sampledByRatio(at(0x8000_0000), 0.5)).toBe(false)
    expect(sampledByRatio(at(0), 0.0001)).toBe(true)
  })

  it('ignores the high bits so every instance decides alike', () => {
    expect(sampledByRatio(`${'f'.repeat(24)}00000001`, 0.5)).toBe(true)
    expect(sampledByRatio(`${'0'.repeat(24)}ffffff00`, 0.5)).toBe(false)
  })
})
