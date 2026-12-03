const CIVIL_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/

// UTC midnight is an arithmetic coordinate here, not the instant the caller's day starts.
function civilDateAtUtcMidnight(value: unknown): Date | undefined {
  if (typeof value !== 'string' || value.length !== 10 || !CIVIL_DATE.test(value)) return
  if (value.startsWith('0000')) return

  const date = new Date(`${value}T00:00:00Z`)
  // Date can normalize an impossible day (such as February 30) rather than reject it.
  if (Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)) return date
}

/** Test for an exact Gregorian YYYY-MM-DD date, with years 0001 through 9999. */
export function isCivilDate(value: unknown): boolean {
  return civilDateAtUtcMidnight(value) !== undefined
}

/** Add signed calendar days. Invalid input or a result outside YYYY-MM-DD throws RangeError. */
export function addCivilDays(value: string, days: number): string {
  if (!Number.isSafeInteger(days)) throw new RangeError('Expected an integer day offset')
  const date = civilDateAtUtcMidnight(value)
  if (!date) throw new RangeError('Expected a Gregorian YYYY-MM-DD date')

  date.setUTCDate(date.getUTCDate() + days)
  const year = date.getUTCFullYear()
  if (!(year >= 1 && year <= 9999)) throw new RangeError('Civil date is outside years 0001–9999')
  return date.toISOString().slice(0, 10)
}

// Most callers repeatedly use one zone. Reuse its formatter without retaining arbitrary zones.
let lastFormatter: { timeZone: string; formatter: Intl.DateTimeFormat } | undefined

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  if (lastFormatter?.timeZone !== timeZone) {
    lastFormatter = {
      timeZone,
      formatter: new Intl.DateTimeFormat('en-US', {
        timeZone,
        calendar: 'gregory',
        numberingSystem: 'latn',
        era: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
    }
  }
  return lastFormatter.formatter
}

/** Convert an instant (Unix epoch milliseconds) to the civil date in an explicit time zone. */
export function instantToCivilDate(epochMs: number, timeZone: string): string {
  if (!Number.isInteger(epochMs)) throw new RangeError('Expected integer epoch milliseconds')
  // Intl would otherwise use the host time zone when the option is omitted at runtime.
  if (typeof timeZone !== 'string' || !timeZone) throw new RangeError('Expected a time zone')

  let year = ''
  let month = ''
  let day = ''
  for (const part of formatterFor(timeZone).formatToParts(epochMs)) {
    switch (part.type) {
      case 'era':
        if (part.value !== 'AD') throw new RangeError('Civil date is outside years 0001–9999')
        break
      case 'year':
        year = part.value.padStart(4, '0')
        break
      case 'month':
        month = part.value
        break
      case 'day':
        day = part.value
        break
    }
  }
  if (year.length > 4) throw new RangeError('Civil date is outside years 0001–9999')
  return `${year}-${month}-${day}`
}
