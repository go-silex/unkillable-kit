/** A frozen clock for the storage suites: only `Date` is faked, so real timers keep running. */
import { afterEach, beforeEach, vi } from 'vitest'

export const day = Date.parse('2026-03-10T09:00:00.000Z')

/** Holds `Date` at `day` for every test of the calling file. */
export function freezeDay() {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(day)
  })
  afterEach(() => {
    vi.useRealTimers()
  })
}
