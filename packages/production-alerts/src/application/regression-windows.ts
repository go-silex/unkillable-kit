import type { ReleaseSample } from '../regression-types'

export type ReleaseWindows = {
  from: string
  to: string
  baseline: ReleaseSample[]
  candidate: ReleaseSample[]
  /** Whether the candidate already spans the full comparison length. */
  full: boolean
}

/** A window without traffic lists no release and is served by any. */
function serves(sample: ReleaseSample, release: string): boolean {
  return sample.releases!.every((item) => item === release)
}

/**
 * Collects consecutive samples served only by `release`, from `start` in direction `step`, while
 * they span at most `lengthMs`; then drops windows without traffic at both ends.
 */
function collect(
  samples: readonly ReleaseSample[],
  start: number,
  step: 1 | -1,
  release: string,
  lengthMs: number,
): ReleaseSample[] {
  const picked: ReleaseSample[] = []
  for (let index = start; index >= 0 && index < samples.length; index += step) {
    const sample = samples[index]!
    if (!serves(sample, release)) break
    const span =
      step === 1
        ? Date.parse(sample.end) - Date.parse((picked[0] ?? sample).start)
        : Date.parse((picked.at(-1) ?? sample).end) - Date.parse(sample.start)
    if (span > lengthMs) break
    if (step === 1) picked.push(sample)
    else picked.unshift(sample)
  }
  return picked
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
 * Picks the latest release change in time-ordered samples: the candidate is the earliest
 * `lengthMs` served only by the newest release after the change, the baseline the latest
 * `lengthMs` served only by the previous release before it. Windows served by both releases
 * belong to neither. `undefined` when the samples show no change.
 */
export function releaseWindows(
  samples: readonly ReleaseSample[],
  lengthMs: number,
): ReleaseWindows | undefined {
  const lastIndex = (match: (sample: ReleaseSample) => boolean) => {
    for (let index = samples.length - 1; index >= 0; index--)
      if (match(samples[index]!)) return index
    return -1
  }
  const latest = lastIndex((sample) => sample.releases?.length === 1)
  if (latest < 0) return undefined
  const to = samples[latest]!.releases![0]!
  const boundary = lastIndex((sample) => !serves(sample, to))
  if (boundary < 0) return undefined
  const changed = samples[boundary]!.releases!
  const from = changed.find((release) => release !== to)!
  const baselineEnd = changed.length === 1 ? boundary : boundary - 1
  const candidate = trimQuiet(collect(samples, boundary + 1, 1, to, lengthMs))
  const baseline = trimQuiet(collect(samples, baselineEnd, -1, from, lengthMs))
  if (!(candidate.length && baseline.length)) return undefined
  const candidateMs = Date.parse(candidate.at(-1)!.end) - Date.parse(candidate[0]!.start)
  return { from, to, baseline, candidate, full: candidateMs >= lengthMs }
}
