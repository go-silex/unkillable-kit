// Exact threshold decisions for ./regression. Every number is read as its shortest decimal
// representation (`String(value)`), so sums and comparisons carry no rounding error.

import type { ChangeThreshold } from './regression-types'

/** `n / 10^scale`. */
type Decimal = { n: bigint; scale: number }

/** An exact invocation-weighted total: `numerator / invocations`. */
export type ExactRatio = { numerator: Decimal; invocations: bigint }

const DECIMAL = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/

/** A finite non-negative number; its digits are bounded by the double format. */
export function decimal(value: number): Decimal {
  const match = DECIMAL.exec(String(value))
  if (!match) throw new RangeError('Expected a finite non-negative number')
  const [, whole, fraction = '', exponent = '0'] = match
  const shift = Number(exponent) - fraction.length
  const digits = BigInt(whole + fraction)
  return shift >= 0 ? { n: digits * 10n ** BigInt(shift), scale: 0 } : { n: digits, scale: -shift }
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale)
  return [a.n * 10n ** BigInt(scale - a.scale), b.n * 10n ** BigInt(scale - b.scale), scale]
}

export function add(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b)
  return { n: x + y, scale }
}

export function times(a: Decimal, factor: bigint): Decimal {
  return { n: a.n * factor, scale: a.scale }
}

export const ZERO: Decimal = { n: 0n, scale: 0 }

/**
 * Whether the candidate differs from the baseline by at least both thresholds, upward for
 * `sign` 1 and downward for -1. Both invocation totals are positive. Cross-multiplying keeps
 * the ratios exact: `c − b ≥ t` ⇔ `C·Bd − B·Cd ≥ t·Cd·Bd`, and `c − b ≥ r·b` ⇔
 * `C·Bd − B·Cd ≥ r·B·Cd`. A zero baseline has no relative change and cannot improve.
 */
export function exceedsExactly(
  baseline: ExactRatio,
  candidate: ExactRatio,
  limit: ChangeThreshold,
  sign: 1 | -1,
): boolean {
  const [up, down, scale] = align(
    times(candidate.numerator, baseline.invocations),
    times(baseline.numerator, candidate.invocations),
  )
  const change: Decimal = { n: BigInt(sign) * (up - down), scale }
  const atLeast = (bound: Decimal) => {
    const [left, right] = align(change, bound)
    return left >= right
  }
  const absolute = times(decimal(limit.absolute), baseline.invocations * candidate.invocations)
  if (!atLeast(absolute)) return false
  if (baseline.numerator.n === 0n) return sign === 1
  const relative = decimal(limit.relative)
  return atLeast({
    n: relative.n * baseline.numerator.n * candidate.invocations,
    scale: relative.scale + baseline.numerator.scale,
  })
}
