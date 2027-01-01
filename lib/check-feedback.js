// Normalized, bounded feedback for zhao_check results. This layer only reads
// fields that each op already returns; it never adds a verdict, never parses
// free text and never treats a successful computation as a passed check.

export const FEEDBACK_SCHEMA = 'zhao.check-feedback/v1';

export const OUTCOMES = Object.freeze([
  'result', 'pass', 'fail', 'inconclusive', 'profile_only',
  'valid', 'invalid', 'premises-contradiction',
  'consistent', 'inconsistent', 'underdetermined',
  'well_formed', 'ill_formed',
  'supported', 'weak', 'unsupported', 'mixed',
]);

const OUTCOME_SET = new Set(OUTCOMES);
const KINDS = new Set(['compute', 'gate', 'formal', 'evidence', 'execution', 'unclassified']);

// Closed op -> kind table. Unknown/future ops deliberately fall back to
// unclassified/result instead of being given a pass/fail meaning.
const OP_KINDS = Object.freeze({
  'bayes:update': 'compute',
  'calibration:score': 'compute',
  'math:eval': 'compute',
  'math:stats': 'compute',
  'math:unit': 'compute',
  'math:int': 'compute',
  'math:hash': 'compute',
  'math:date': 'compute',
  'team:plan': 'compute',
  'change:lens': 'compute',
  'change:diff': 'compute',
  'logic:check': 'formal',
  'logic:syllogism': 'formal',
  'inference:check': 'formal',
  'cipher:substitution': 'formal',
  'cite:check': 'evidence',
  'code:check': 'execution',
  'claim:gate': 'gate',
  'risk:audit': 'gate',
  'numeric:check': 'gate',
});

const RESULT_ONLY = Object.freeze(['result']);
const OP_OUTCOMES = Object.freeze({
  'claim:gate': new Set(['pass', 'fail', 'inconclusive', 'result']),
  'risk:audit': new Set(['pass', 'fail', 'profile_only', 'result']),
  'numeric:check': new Set(['pass', 'fail', 'result']),
  'logic:syllogism': new Set(['valid', 'invalid', 'premises-contradiction', 'result']),
  'logic:check': new Set(['valid', 'invalid', 'premises-contradiction', 'result']),
  'cipher:substitution': new Set(['consistent', 'inconsistent', 'underdetermined', 'result']),
  'inference:check': new Set(['well_formed', 'ill_formed', 'result']),
  'cite:check': new Set(['supported', 'weak', 'unsupported', 'mixed', 'result']),
  'code:check': new Set(['fail', 'result']),
});
const RESULT_ONLY_SET = new Set(RESULT_ONLY);
const SAFE_OP = /^[a-z][a-z0-9:_-]{0,39}$/;
const SAFE_FEEDBACK_OP = /^[a-z0-9][a-z0-9:_-]{0,39}$/;

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function upper(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : undefined;
}

function finiteNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function outcomeMap(value, table) {
  return table[upper(value)] || 'result';
}

function citeFeedback(value) {
  const summary = asObject(value?.summary);
  if (!summary) return { outcome: 'result' };
  const { claims, supported, weak, unsupported } = summary;
  if (![claims, supported, weak, unsupported].every(finiteNonNegativeInteger)) return { outcome: 'result' };
  if (supported + weak + unsupported !== claims) return { outcome: 'result' };
  if (claims === 0) return { outcome: 'result' };
  let outcome;
  if (supported === claims) outcome = 'supported';
  else if (supported === 0 && weak === 0) outcome = 'unsupported';
  else if (supported === 0 && unsupported === 0) outcome = 'weak';
  else outcome = 'mixed';
  return { outcome, counts: { claims, supported, weak, unsupported } };
}

function logicCheckOutcome(value) {
  if (value.consistent === false) return 'premises-contradiction';
  if (Array.isArray(value.unsound) && value.unsound.length > 0) return 'invalid';
  const entail = upper(value.entail);
  if (entail === 'INVALID') return 'invalid';
  if (entail === 'VALID') return 'valid';
  return 'result';
}

function outcomeFor(op, value) {
  switch (op) {
    case 'claim:gate':
      return outcomeMap(value.verdict, { PASS: 'pass', FAIL: 'fail', INCONCLUSIVE: 'inconclusive' });
    case 'risk:audit':
      return outcomeMap(value.verdict, { PASS: 'pass', FAIL: 'fail', PROFILE_ONLY: 'profile_only' });
    case 'numeric:check':
      return typeof value.passed === 'boolean' ? (value.passed ? 'pass' : 'fail') : 'result';
    case 'logic:syllogism':
      return outcomeMap(value.verdict, {
        VALID: 'valid',
        INVALID: 'invalid',
        'PREMISES-CONTRADICTION': 'premises-contradiction',
      });
    case 'cipher:substitution':
      return outcomeMap(value.verdict, {
        CONSISTENT: 'consistent',
        INCONSISTENT: 'inconsistent',
        UNDERDETERMINED: 'underdetermined',
      });
    case 'logic:check':
      return logicCheckOutcome(value);
    case 'inference:check':
      if (value.wellFormed === true) return 'well_formed';
      if (value.wellFormed === false) return 'ill_formed';
      return 'result';
    case 'cite:check':
      return citeFeedback(value).outcome;
    case 'code:check': {
      const syntaxFailed = value.syntax?.ok === false;
      const vectorFailed = Array.isArray(value.vectors) && value.vectors.some((item) => item?.pass === false);
      const runFailed = !!value.run && value.run.exit !== 0;
      return syntaxFailed || vectorFailed || runFailed ? 'fail' : 'result';
    }
    default:
      return 'result';
  }
}

export function feedbackForSuccess(op, value) {
  const candidate = typeof op === 'string' ? op : '';
  const name = SAFE_OP.test(candidate) ? candidate : 'unknown';
  const kind = Object.hasOwn(OP_KINDS, name) ? OP_KINDS[name] : 'unclassified';
  const data = asObject(value) || {};
  let outcome = 'result';
  try {
    outcome = outcomeFor(name, data);
    if (!OUTCOME_SET.has(outcome)) outcome = 'result';
  } catch {
    outcome = 'result';
  }
  const feedback = { schema: FEEDBACK_SCHEMA, scope: 'single', op: name, kind, outcome };
  if (name === 'cite:check') {
    try {
      const counts = citeFeedback(data).counts;
      if (counts && outcome !== 'result') feedback.counts = counts;
    } catch {
      // Keep the conservative result feedback without counts.
    }
  }
  return feedback;
}

export function feedbackForBatch(results) {
  const list = Array.isArray(results) ? results : [];
  const counts = {};
  let executed = 0;
  let failed = 0;
  for (const entry of list) {
    if (!entry || entry.ok !== true) {
      failed += 1;
      counts.error = (counts.error || 0) + 1;
      continue;
    }
    executed += 1;
    const fb = asObject(entry.feedback);
    const token = fb && fb.schema === FEEDBACK_SCHEMA && OUTCOME_SET.has(fb.outcome) ? fb.outcome : 'result';
    counts[token] = (counts[token] || 0) + 1;
  }
  const ordered = {};
  for (const key of [...OUTCOMES, 'error']) {
    if (counts[key] > 0) ordered[key] = counts[key];
  }
  return {
    schema: FEEDBACK_SCHEMA,
    scope: 'batch',
    total: list.length,
    executed,
    failed,
    counts: ordered,
  };
}

// Shape-check a feedback object coming from a possibly older/untrusted tool
// result. Consumers use this before rendering; invalid input returns undefined.
export function normalizeFeedback(raw) {
  const fb = asObject(raw);
  if (!fb || fb.schema !== FEEDBACK_SCHEMA) return undefined;
  if (fb.scope === 'single') {
    if (typeof fb.op !== 'string' || !SAFE_FEEDBACK_OP.test(fb.op)) return undefined;
    const known = Object.hasOwn(OP_KINDS, fb.op);
    const expectedKind = known ? OP_KINDS[fb.op] : 'unclassified';
    if (!KINDS.has(fb.kind) || fb.kind !== expectedKind) return undefined;
    const allowed = known ? (OP_OUTCOMES[fb.op] || RESULT_ONLY_SET) : RESULT_ONLY_SET;
    if (!OUTCOME_SET.has(fb.outcome) || !allowed.has(fb.outcome)) return undefined;
    if (fb.counts !== undefined) {
      if (fb.op !== 'cite:check') return undefined;
      const c = asObject(fb.counts);
      if (!c) return undefined;
      const keys = Object.keys(c);
      if (keys.length !== 4 || !['claims', 'supported', 'weak', 'unsupported'].every((k) => keys.includes(k))) return undefined;
      if (!['claims', 'supported', 'weak', 'unsupported'].every((k) => Number.isInteger(c[k]) && c[k] >= 0)) return undefined;
      if (c.supported + c.weak + c.unsupported !== c.claims) return undefined;
    }
    return {
      scope: 'single',
      op: fb.op,
      kind: fb.kind,
      outcome: fb.outcome,
      ...(fb.counts ? { counts: { ...fb.counts } } : {}),
    };
  }
  if (fb.scope === 'batch') {
    const { total, executed, failed } = fb;
    if (![total, executed, failed].every((n) => Number.isInteger(n) && n >= 0 && n <= 50)) return undefined;
    if (executed + failed !== total || total === 0) return undefined;
    const c = asObject(fb.counts);
    if (!c) return undefined;
    const allowed = new Set([...OUTCOMES, 'error']);
    const entries = Object.entries(c);
    if (entries.length === 0) return undefined;
    let sum = 0;
    const counts = {};
    for (const [key, n] of entries) {
      if (!allowed.has(key) || !Number.isInteger(n) || n <= 0) return undefined;
      counts[key] = n;
      sum += n;
    }
    if (sum !== total || (counts.error || 0) !== failed) return undefined;
    return { scope: 'batch', total, executed, failed, counts };
  }
  return undefined;
}
