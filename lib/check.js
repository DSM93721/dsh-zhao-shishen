// Stateless deterministic calculators exposed by `zhao_check`.
import { bayesRange, calibrationSummary } from './calc.js';
import { CHECK_OPS, CHECK_SCHEMAS } from './schema.js';
import { validateSchema } from './validate.js';

function rangeProblem(range, label) {
  if (!range || range.lo > range.hi) throw new Error(`${label} needs lo ≤ hi`);
  return null;
}

export function runCheck(op, args) {
  if (!CHECK_OPS.includes(op)) throw new Error(`invalid op: ${op}`);
  const errors = validateSchema(CHECK_SCHEMAS[op], args, 'args');
  if (errors.length) throw new Error(errors.join('; '));
  if (op === 'bayes:update') {
    rangeProblem(args.prior, 'prior');
    rangeProblem(args.likelihood.ifTrue, 'likelihood.ifTrue');
    rangeProblem(args.likelihood.ifFalse, 'likelihood.ifFalse');
    if (args.likelihood.ifTrue.hi === 0 && args.likelihood.ifFalse.hi === 0) throw new Error('likelihood cannot be zero under both hypotheses');
    const posterior = bayesRange(args.prior, args.likelihood);
    return {
      prior: args.prior,
      likelihood: args.likelihood,
      posterior: { lo: posterior.lo, hi: posterior.hi },
      direction: posterior.direction || 'inconclusive',
      ...(posterior.degenerate ? { degenerate: true, warning: posterior.warning } : {}),
      note: '后验只在给定先验与似然区间内条件有效；区间不表示置信保证，也不验证输入概率是否校准。',
    };
  }
  if (op === 'calibration:score') {
    const summary = calibrationSummary(args.forecasts.map((item) => ({ probability: item.probability, outcome: item.outcome })));
    return {
      ...summary,
      forecasts: args.forecasts,
      note: `${summary.note} 未结算预测不应纳入 Brier。`,
    };
  }
  throw new Error(`unsupported op: ${op}`);
}
