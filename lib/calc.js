// Stateless calculation helpers retained for the `zhao_check` calculator.
// These compute only from caller-provided intervals or resolved outcomes; they
// do not verify that inputs are calibrated or that outcomes are true.

function round6(value) {
  return Math.round((value + Number.EPSILON) * 1e6) / 1e6;
}

export function bayesRange(prior, likelihood) {
  const pLow = prior.lo;
  const pHigh = prior.hi;
  const aLow = likelihood.ifTrue.lo;
  const aHigh = likelihood.ifTrue.hi;
  const bLow = likelihood.ifFalse.lo;
  const bHigh = likelihood.ifFalse.hi;
  const values = [];
  for (const p of [pLow, pHigh]) {
    for (const a of [aLow, aHigh]) {
      for (const b of [bLow, bHigh]) {
        const denom = p * a + (1 - p) * b;
        if (denom > 0) values.push((p * a) / denom);
      }
    }
  }
  if (values.length === 0) {
    return { lo: round6(pLow), hi: round6(pHigh), degenerate: true, warning: 'No defined Bayesian update for these endpoints; prior kept.' };
  }
  const lo = round6(Math.min(...values));
  const hi = round6(Math.max(...values));
  let direction = 'inconclusive';
  if (lo > prior.hi + 1e-9) direction = 'supports';
  else if (hi < prior.lo - 1e-9) direction = 'weakens';
  else if (Math.abs(lo - prior.lo) < 1e-9 && Math.abs(hi - prior.hi) < 1e-9) direction = 'no-change';
  return { lo, hi, degenerate: false, direction };
}

export function calibrationSummary(items) {
  const n = items.length;
  if (!n) {
    return { n: 0, brier: null, baseRate: null, baseRateBrier: null, skillScore: null, meanProbability: null, observedFrequency: null, note: '暂无已结算预测；Brier 只能在自报结果后计算。' };
  }
  const brier = items.reduce((sum, item) => sum + (item.probability - (item.outcome ? 1 : 0)) ** 2, 0) / n;
  const baseRate = items.reduce((sum, item) => sum + (item.outcome ? 1 : 0), 0) / n;
  const baseRateBrier = items.reduce((sum, item) => sum + (baseRate - (item.outcome ? 1 : 0)) ** 2, 0) / n;
  const meanProbability = items.reduce((sum, item) => sum + item.probability, 0) / n;
  return {
    n,
    brier: round6(brier),
    baseRate: round6(baseRate),
    baseRateBrier: round6(baseRateBrier),
    skillScore: baseRateBrier > 0 ? round6(1 - brier / baseRateBrier) : null,
    meanProbability: round6(meanProbability),
    observedFrequency: round6(baseRate),
    note: '预测结算与结果均为自报；Brier 衡量这个样本上的概率质量，不是真实智力、真理或独立验证。',
  };
}
