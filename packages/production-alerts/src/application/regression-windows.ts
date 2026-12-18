import type { ReleaseSample } from '../regression-types'
import { WINDOW_MS } from './config'
import type { ObservedWindow } from './measure'

export type ReleaseWindows = {
  from: string
  to: string
  baseline: ReleaseSample[]
  candidate: ReleaseSample[]
  /** Whether the candidate already spans the full comparison length. */
  full: boolean
}

const subset = (releases: readonly string[], allowed: readonly string[]) =>
  releases.every((release) => allowed.includes(release))

/**
 * Walks back from `start` over the windows of a zone of `releases`. An exact window ends the
 * zone unless it `fits`; an inexact one ends it, ambiguously, when it shows a release outside
 * the zone or was not fully read, and is otherwise passed as a gap. Returns the index of the window that ends the zone
 * (-1 at the start of the series) and whether a gap separates it from the zone, which makes the
 * transition ambiguous. Only an exact window naming a release of the zone proves that the zone
 * continues past a gap: a quiet window names none.
 */
function zoneStart(
  windows: readonly ObservedWindow[],
  start: number,
  releases: readonly string[],
  fits: (seen: readonly string[]) => boolean = (seen) => subset(seen, releases),
) {
  let gap = false
  for (let index = start; index >= 0; index--) {
    const { seen, exact, unread } = windows[index]!
    if (unread || !subset(seen, releases)) return { stop: index, gap: gap || !exact }
    if (!exact) gap = true
    else if (!fits(seen)) return { stop: index, gap }
    else if (seen.length > 0) gap = false
  }
  return { stop: -1, gap }
}

/**
 * Comparable samples of `windows[from..to]` (inclusive, in time order) spanning at most
 * `lengthMs` from the sample nearest the change (`step` 1: from `from` on; -1: from `to` back),
 * without windows without traffic at either end. `cut` is the window just past the range that
 * a read limit or receiver losses cut: when it is within that same reach, it may hold samples
 * that were not read, and there is no comparison (`undefined`).
 */
function collect(
  windows: readonly ObservedWindow[],
  range: { from: number; to: number },
  step: 1 | -1,
  lengthMs: number,
  cut?: number,
): ReleaseSample[] | undefined {
  const picked: ReleaseSample[] = []
  let anchor: number | undefined
  // A window is within reach when it and the anchor, both included, span at most `lengthMs`.
  const reaches = (index: number) =>
    anchor === undefined || (Math.abs(index - anchor) + 1) * WINDOW_MS <= lengthMs
  const first = step === 1 ? range.from : range.to
  for (let index = first; index >= range.from && index <= range.to; index += step) {
    const sample = windows[index]!.sample
    if (!sample) continue
    if (!reaches(index)) break
    anchor ??= index
    if (step === 1) picked.push(sample)
    else picked.unshift(sample)
  }
  if (cut !== undefined && anchor !== undefined && reaches(cut)) return undefined
  return trimQuiet(picked)
}

/** Windows without traffic at either end add nothing to a comparison window. */
function trimQuiet(samples: ReleaseSample[]): ReleaseSample[] {
  const first = samples.findIndex((sample) => sample.invocations > 0)
  if (first < 0) return []
  let last = samples.length - 1
  while (samples[last]!.invocations === 0) last--
  return samples.slice(first, last + 1)
}

/**
 * The latest release change as three zones read back from the newest window: the candidate
 * (only `to`), an optional overlap (only `from` and `to`, with `to` present), and the baseline
 * (only `from`). Windows without traffic belong to the zone around them. The predecessor must be
 * unique, no inexact window may separate two zones, and no window may show a release foreign to
 * its zone or be cut by the read limit; otherwise, or without a change, there is no comparison. Seen releases are a sorted
 * set, so the result never depends on row order.
 */
function transition(windows: readonly ObservedWindow[]) {
  // The newest exact window with traffic; later windows may only show its release so far.
  let latest = windows.length - 1
  while (latest >= 0 && !(windows[latest]!.exact && windows[latest]!.seen.length > 0)) latest--
  const newest = windows[latest]?.seen
  if (newest?.length !== 1) return
  const to = newest[0]!
  const later = windows.slice(latest + 1)
  if (later.some((window) => window.unread || !subset(window.seen, [to]))) return
  const candidate = zoneStart(windows, latest, [to])
  if (candidate.stop < 0 || candidate.gap) return
  const changed = windows[candidate.stop]!.seen
  const others = changed.filter((release) => release !== to)
  if (others.length !== 1) return
  const from = others[0]!
  let baselineEnd = candidate.stop
  if (changed.includes(to)) {
    const overlap = zoneStart(
      windows,
      candidate.stop,
      [from, to],
      (seen) => seen.includes(to) || seen.length === 0,
    )
    const head = windows[overlap.stop]
    if (overlap.gap || !head?.exact || head.seen.join() !== from) return
    baselineEnd = overlap.stop
  }
  const baseline = zoneStart(windows, baselineEnd, [from])
  return {
    from,
    to,
    candidateFrom: candidate.stop + 1,
    baselineEnd,
    baselineFrom: baseline.stop + 1,
    /** The cut window that ends the baseline zone, if any: older rows may lie beyond it. */
    baselineCut: windows[baseline.stop]?.unread ? baseline.stop : undefined,
  }
}

/**
 * Picks the latest release change in time-ordered windows (see `transition`): the candidate is
 * the earliest `lengthMs` of comparable windows after the change, the baseline the latest
 * `lengthMs` before it. Overlap windows belong to neither. A baseline that a read limit or
 * receiver losses may have cut short is never compared (see `collect`).
 */
export function releaseWindows(
  windows: readonly ObservedWindow[],
  lengthMs: number,
): ReleaseWindows | undefined {
  const change = transition(windows)
  if (!change) return undefined
  const candidate = collect(
    windows,
    { from: change.candidateFrom, to: windows.length - 1 },
    1,
    lengthMs,
  )
  const baseline = collect(
    windows,
    { from: change.baselineFrom, to: change.baselineEnd },
    -1,
    lengthMs,
    change.baselineCut,
  )
  if (!(candidate?.length && baseline?.length)) return undefined
  const candidateMs = Date.parse(candidate.at(-1)!.end) - Date.parse(candidate[0]!.start)
  return { from: change.from, to: change.to, baseline, candidate, full: candidateMs >= lengthMs }
}
