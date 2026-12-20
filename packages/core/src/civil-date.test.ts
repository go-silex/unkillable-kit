import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addCivilDays, instantToCivilDate, isCivilDate } from './index'

const paris = 'Europe/Paris'

describe('isCivilDate', () => {
  it.each(['0001-01-01', '0099-12-31', '2000-02-29', '2024-02-29', '9999-12-31'])(
    'accepts %s',
    (value) => {
      expect(isCivilDate(value)).toBe(true)
    },
  )

  it.each([
    '0000-01-01',
    '10000-01-01',
    '1900-02-29',
    '2023-02-29',
    '2024-02-30',
    '2024-04-31',
    '2024-00-01',
    '2024-13-01',
    '2024-01-00',
    '2024-1-01',
    '2024-01-1',
    '２０２４-01-01',
    '2024-01-01T00:00:00Z',
    '2024-01-01\n',
    ' 2024-01-01',
    '',
    20240101,
    null,
    undefined,
    { toString: () => '2024-01-01' },
  ])('rejects %j', (value) => {
    expect(isCivilDate(value)).toBe(false)
  })
})

describe('addCivilDays', () => {
  it.each([
    ['2024-02-28', 2, '2024-03-01'],
    ['2024-03-01', -1, '2024-02-29'],
    ['2023-12-31', 1, '2024-01-01'],
    ['0099-12-31', 1, '0100-01-01'],
    ['0001-01-01', 0, '0001-01-01'],
  ])('adds a signed offset: %s + %s days = %s', (value, days, expected) => {
    expect(addCivilDays(value, days)).toBe(expected)
  })

  it('reaches the second date from the signed offset between two UTC day indices', async () => {
    const msPerUtcDay = 86_400_000
    const day = fc.integer({
      min: Date.parse('0001-01-01T00:00:00Z') / msPerUtcDay,
      max: Date.parse('9999-12-31T00:00:00Z') / msPerUtcDay,
    })
    const civilDate = (utcDay: number) => new Date(utcDay * msPerUtcDay).toISOString().slice(0, 10)

    await fc.assert(
      fc.property(day, day, (startDay, destinationDay) => {
        const offset = destinationDay - startDay
        expect(addCivilDays(civilDate(startDay), offset)).toBe(civilDate(destinationDay))
      }),
    )
  })

  it.each([
    ['2024-02-30', 0],
    ['2024-01-01\n', 1],
    ['2024-01-01', 0.5],
    ['2024-01-01', Number.NaN],
    ['2024-01-01', Number.POSITIVE_INFINITY],
    ['2024-01-01', Number.MAX_SAFE_INTEGER + 1],
    ['0001-01-01', -1],
    ['9999-12-31', 1],
  ])('throws RangeError for %j + %s days', (value, days) => {
    expect(() => addCivilDays(value, days)).toThrow(RangeError)
  })
})

describe('instantToCivilDate', () => {
  it('uses the supplied zone to determine the date of the same instant', () => {
    const epochMs = Date.parse('2024-07-14T22:30:00Z')
    expect(instantToCivilDate(epochMs, 'UTC')).toBe('2024-07-14')
    expect(instantToCivilDate(epochMs, paris)).toBe('2024-07-15')
  })

  it.each([
    ['summer', '2024-07-14T22:00:00Z', '2024-07-14', '2024-07-15'],
    ['winter', '2024-01-14T23:00:00Z', '2024-01-14', '2024-01-15'],
  ])('changes date at Paris local midnight in %s', (_season, midnight, before, after) => {
    const epochMs = Date.parse(midnight)
    expect(instantToCivilDate(epochMs - 1, paris)).toBe(before)
    expect(instantToCivilDate(epochMs, paris)).toBe(after)
  })

  it.each([
    ['spring forward', '2024-03-30T22:30:00Z', '2024-03-30', '2024-03-31', '2024-04-01'],
    ['fall back', '2024-10-26T22:30:00Z', '2024-10-27', '2024-10-28', '2024-10-27'],
  ])(
    'distinguishes the next Paris civil day from 24 elapsed hours at %s',
    (_transition, instant, currentDay, nextDay, elapsedDay) => {
      const epochMs = Date.parse(instant)
      const date = instantToCivilDate(epochMs, paris)
      expect(date).toBe(currentDay)
      expect(addCivilDays(date, 1)).toBe(nextDay)
      expect(instantToCivilDate(epochMs + 24 * 60 * 60 * 1000, paris)).toBe(elapsedDay)
    },
  )

  it('throws RangeError when the zone is omitted by a JavaScript caller', () => {
    expect(() => Reflect.apply(instantToCivilDate, undefined, [0])).toThrow(RangeError)
  })

  it.each(['', 'Not/A_Time_Zone'])('throws RangeError for zone %j', (zone) => {
    expect(() => instantToCivilDate(0, zone)).toThrow(RangeError)
  })

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0.5, 8_640_000_000_000_001])(
    'throws RangeError for invalid epoch milliseconds %s',
    (epochMs) => {
      expect(() => instantToCivilDate(epochMs, 'UTC')).toThrow(RangeError)
    },
  )

  it('supports the first and last civil dates', () => {
    expect(instantToCivilDate(Date.parse('0001-01-01T00:00:00Z'), 'UTC')).toBe('0001-01-01')
    expect(instantToCivilDate(Date.parse('9999-12-31T23:59:59.999Z'), 'UTC')).toBe('9999-12-31')
  })

  it.each([
    ['0000-12-31T23:59:59.999Z', 'UTC'],
    ['9999-12-31T23:30:00Z', paris],
  ])('throws RangeError when %s in %s falls outside civil years 0001–9999', (instant, zone) => {
    expect(() => instantToCivilDate(Date.parse(instant), zone)).toThrow(RangeError)
  })
})
