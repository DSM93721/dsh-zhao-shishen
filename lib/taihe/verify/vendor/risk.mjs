// risk: paired-outcome downside profile and optional predeclared threshold gate.
// Motivated by H71: a decent mean/win count can coexist with a catastrophic single loss.

const finiteArray = (xs, name) => {
  if (!Array.isArray(xs) || !xs.length) throw new Error(`${name} must be a non-empty number[]`);
  return xs.map((v, i) => {
    if (typeof v === 'boolean' || v === null || !Number.isFinite(Number(v))) throw new Error(`${name}[${i}] is not a finite number`);
    return Number(v);
  });
};
const threshold = (v, name, min, max = Infinity) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a finite number in [${min}, ${max}]`);
  return n;
};

export function audit(a = {}) {
  const candidate = finiteArray(a.values, 'values');
  const baseline = a.baseline === undefined || a.baseline === null ? null : finiteArray(a.baseline, 'baseline');
  if (baseline && baseline.length !== candidate.length) throw new Error('values and baseline must have equal length');
  const xs = baseline ? candidate.map((v, i) => v - baseline[i]) : candidate;
  const sorted = [...xs].sort((x, y) => x - y);
  const n = xs.length;
  const total = xs.reduce((s, v) => s + v, 0);
  const mean = total / n;
  const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const sd = n > 1 ? Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1)) : null;
  const downsideDeviation = Math.sqrt(xs.reduce((s, v) => s + Math.min(0, v) ** 2, 0) / n);
  const wins = xs.filter((v) => v > 0).length;
  const losses = xs.filter((v) => v < 0).length;
  const ties = n - wins - losses;
  const limits = {
    minN: threshold(a.minN, 'minN', 0),
    minMean: threshold(a.minMean, 'minMean', -Infinity),
    minMedian: threshold(a.minMedian, 'minMedian', -Infinity),
    minWinRate: threshold(a.minWinRate, 'minWinRate', 0, 1),
    maxLoss: threshold(a.maxLoss, 'maxLoss', 0),
    minTotal: threshold(a.minTotal, 'minTotal', -Infinity),
  };
  const checks = {};
  if (limits.minN !== null) checks.minN = { limit: limits.minN, actual: n, pass: n >= limits.minN };
  if (limits.minMean !== null) checks.minMean = { limit: limits.minMean, actual: mean, pass: mean >= limits.minMean };
  if (limits.minMedian !== null) checks.minMedian = { limit: limits.minMedian, actual: median, pass: median >= limits.minMedian };
  if (limits.minWinRate !== null) checks.minWinRate = { limit: limits.minWinRate, actual: wins / n, pass: wins / n >= limits.minWinRate };
  if (limits.maxLoss !== null) checks.maxLoss = { limitMagnitude: limits.maxLoss, actualWorst: sorted[0], pass: sorted[0] >= -limits.maxLoss };
  if (limits.minTotal !== null) checks.minTotal = { limit: limits.minTotal, actual: total, pass: total >= limits.minTotal };
  const verdict = Object.keys(checks).length ? (Object.values(checks).every((c) => c.pass) ? 'PASS' : 'FAIL') : 'PROFILE_ONLY';
  return {
    n, input: baseline ? 'candidate_minus_baseline' : 'paired_differences', unit: a.unit ?? 'input_units',
    total, mean, median, sd, downsideDeviation, worst: sorted[0], best: sorted[n - 1],
    wins, losses, ties, winRate: wins / n, lossRate: losses / n,
    thresholds: limits, checks, verdict,
    note: 'Empirical risk profile only; wins require d>0, maxLoss bounds the worst loss magnitude, no confidence or significance claim.',
  };
}
