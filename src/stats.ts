/**
 * Tiny statistics module for benchmark aggregation.
 *
 * We deliberately compute on small samples (typically 3–10 iterations),
 * so all the algorithms here are O(n) or O(n log n) and use exact
 * (not streaming) implementations.
 */

export interface Stats {
  n: number
  min: number
  max: number
  mean: number
  median: number
  p95: number
  stdev: number
}

const quantile = (sorted: number[], q: number): number => {
  if (sorted.length === 0) return NaN
  if (sorted.length === 1) return sorted[0]
  // Linear interpolation between the two adjacent ranks.
  const idx = (sorted.length - 1) * q
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  const frac = idx - lo
  return sorted[lo] * (1 - frac) + sorted[hi] * frac
}

export const computeStats = (samples: number[]): Stats => {
  const n = samples.length
  if (n === 0) {
    return { n: 0, min: NaN, max: NaN, mean: NaN, median: NaN, p95: NaN, stdev: NaN }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = samples.reduce((s, v) => s + v, 0)
  const mean = sum / n
  const variance =
    n > 1
      ? samples.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)
      : 0
  return {
    n,
    min: sorted[0],
    max: sorted[n - 1],
    mean,
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    stdev: Math.sqrt(variance),
  }
}

/**
 * Aggregate a list of samples grouped by key into a stats record per
 * key. Used to roll up per-phase timings and per-counter byte totals.
 */
export const aggregateBy = <K extends string>(
  rows: Array<Record<K, number>>
): Record<K, Stats> => {
  if (rows.length === 0) return {} as Record<K, Stats>
  const keys = new Set<K>()
  for (const row of rows) for (const k of Object.keys(row) as K[]) keys.add(k)
  const out = {} as Record<K, Stats>
  for (const k of keys) {
    const samples = rows
      .map(r => r[k])
      .filter((v): v is number => typeof v === "number" && !Number.isNaN(v))
    out[k] = computeStats(samples)
  }
  return out
}
