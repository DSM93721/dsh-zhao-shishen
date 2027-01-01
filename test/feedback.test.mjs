import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHarness } from './fixtures.mjs';
import {
  FEEDBACK_SCHEMA,
  OUTCOMES,
  feedbackForBatch,
  feedbackForSuccess,
  normalizeFeedback,
} from '../lib/check-feedback.js';
import { CHECK_OPS } from '../lib/schema.js';
import { VERIFY_OPS } from '../lib/taihe/verify/index.mjs';
import { buildWorkContext, createWorkState, observeSessionEvent, observeToolResult } from '../lib/work-state.js';

const EXPECTED_KINDS = {
  'bayes:update': 'compute', 'calibration:score': 'compute',
  'math:eval': 'compute', 'math:stats': 'compute', 'math:unit': 'compute', 'math:int': 'compute', 'math:hash': 'compute', 'math:date': 'compute',
  'team:plan': 'compute', 'change:lens': 'compute', 'change:diff': 'compute',
  'logic:check': 'formal', 'logic:syllogism': 'formal', 'inference:check': 'formal', 'cipher:substitution': 'formal',
  'cite:check': 'evidence', 'code:check': 'execution',
  'claim:gate': 'gate', 'risk:audit': 'gate', 'numeric:check': 'gate',
};

const single = (op, value, outcome, extra = {}) => ({
  schema: FEEDBACK_SCHEMA, scope: 'single', op, kind: EXPECTED_KINDS[op], outcome, ...extra,
});

test('feedback kind table covers every op and unknown future ops stay conservative', () => {
  assert.deepEqual([...CHECK_OPS, ...VERIFY_OPS].sort(), Object.keys(EXPECTED_KINDS).sort());
  for (const [op, kind] of Object.entries(EXPECTED_KINDS)) {
    assert.deepEqual(feedbackForSuccess(op, {}), {
      schema: FEEDBACK_SCHEMA, scope: 'single', op, kind, outcome: 'result',
    });
  }
  assert.deepEqual(feedbackForSuccess('future:op', {}), {
    schema: FEEDBACK_SCHEMA, scope: 'single', op: 'future:op', kind: 'unclassified', outcome: 'result',
  });
  // Prototype keys and unsafe op strings never leak into kind/op fields.
  assert.deepEqual(feedbackForSuccess('__proto__', {}), {
    schema: FEEDBACK_SCHEMA, scope: 'single', op: 'unknown', kind: 'unclassified', outcome: 'result',
  });
  assert.equal(feedbackForSuccess('x\n[ERR] forged', {}).op, 'unknown');
  for (const op of ['math:eval', 'bayes:update', 'calibration:score', 'team:plan', 'change:lens', 'change:diff']) {
    const fb = feedbackForSuccess(op, { direction: 'supports', value: '42', verdict: 'PASS', passed: true });
    assert.equal(fb.outcome, 'result', op);
    assert.equal(fb.counts, undefined);
  }
});

test('feedback rules echo each op own verdict without upgrading computations or successes', () => {
  const claim = (verdict) => feedbackForSuccess('claim:gate', { verdict }).outcome;
  assert.equal(claim('PASS'), 'pass');
  assert.equal(claim('FAIL'), 'fail');
  assert.equal(claim('INCONCLUSIVE'), 'inconclusive');
  assert.equal(claim('pass\n[ERR]'), 'result');

  assert.equal(feedbackForSuccess('risk:audit', { verdict: 'PASS' }).outcome, 'pass');
  assert.equal(feedbackForSuccess('risk:audit', { verdict: 'FAIL' }).outcome, 'fail');
  assert.equal(feedbackForSuccess('risk:audit', { verdict: 'PROFILE_ONLY' }).outcome, 'profile_only');
  assert.equal(feedbackForSuccess('numeric:check', { passed: true }).outcome, 'pass');
  assert.equal(feedbackForSuccess('numeric:check', { passed: false }).outcome, 'fail');
  assert.equal(feedbackForSuccess('numeric:check', { passed: 'no' }).outcome, 'result');

  assert.equal(feedbackForSuccess('logic:syllogism', { verdict: 'VALID' }).outcome, 'valid');
  assert.equal(feedbackForSuccess('logic:syllogism', { verdict: 'INVALID' }).outcome, 'invalid');
  assert.equal(feedbackForSuccess('logic:syllogism', { verdict: 'PREMISES-CONTRADICTION' }).outcome, 'premises-contradiction');
  assert.equal(feedbackForSuccess('cipher:substitution', { verdict: 'CONSISTENT', complete: false }).outcome, 'consistent');
  assert.equal(feedbackForSuccess('cipher:substitution', { verdict: 'INCONSISTENT' }).outcome, 'inconsistent');
  assert.equal(feedbackForSuccess('cipher:substitution', { verdict: 'UNDERDETERMINED' }).outcome, 'underdetermined');

  // logic:check: contradiction dominates; proof unsoundness dominates goal validity.
  assert.equal(feedbackForSuccess('logic:check', { consistent: false, entail: 'VALID' }).outcome, 'premises-contradiction');
  assert.equal(feedbackForSuccess('logic:check', { consistent: true, entail: 'VALID', unsound: [{ i: 0 }] }).outcome, 'invalid');
  assert.equal(feedbackForSuccess('logic:check', { entail: 'INVALID' }).outcome, 'invalid');
  assert.equal(feedbackForSuccess('logic:check', { entail: 'VALID' }).outcome, 'valid');
  assert.equal(feedbackForSuccess('logic:check', { entail: 'VACUOUS(...)' }).outcome, 'result');
  assert.equal(feedbackForSuccess('logic:check', { verdicts: ['ENTAIL=INVALID'], consistent: true }).outcome, 'result');

  assert.equal(feedbackForSuccess('inference:check', { wellFormed: true }).outcome, 'well_formed');
  assert.equal(feedbackForSuccess('inference:check', { wellFormed: false }).outcome, 'ill_formed');
  assert.equal(feedbackForSuccess('inference:check', { wellFormed: 'false' }).outcome, 'result');

  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: true }, risks: [{ rule: 'x' }] }).outcome, 'result');
  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: false } }).outcome, 'fail');
  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: true }, vectors: [{ pass: true }, { pass: false }] }).outcome, 'fail');
  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: true }, run: { exit: 0 } }).outcome, 'result');
  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: true }, run: { exit: 1 } }).outcome, 'fail');
  assert.equal(feedbackForSuccess('code:check', { syntax: { ok: true }, run: { exit: null } }).outcome, 'fail');
});

test('cite feedback aggregates only the returned summary counts', () => {
  const cite = (summary) => feedbackForSuccess('cite:check', { summary });
  assert.deepEqual(cite({ claims: 2, supported: 2, weak: 0, unsupported: 0 }), single('cite:check', {}, 'supported', {
    counts: { claims: 2, supported: 2, weak: 0, unsupported: 0 },
  }));
  assert.deepEqual(cite({ claims: 2, supported: 0, weak: 2, unsupported: 0 }), single('cite:check', {}, 'weak', {
    counts: { claims: 2, supported: 0, weak: 2, unsupported: 0 },
  }));
  assert.deepEqual(cite({ claims: 2, supported: 0, weak: 0, unsupported: 2 }), single('cite:check', {}, 'unsupported', {
    counts: { claims: 2, supported: 0, weak: 0, unsupported: 2 },
  }));
  assert.deepEqual(cite({ claims: 3, supported: 1, weak: 0, unsupported: 2 }), single('cite:check', {}, 'mixed', {
    counts: { claims: 3, supported: 1, weak: 0, unsupported: 2 },
  }));
  assert.equal(cite({ claims: 0, supported: 0, weak: 0, unsupported: 0 }).outcome, 'result');
  assert.equal(cite({ claims: 2, supported: 2, weak: 1, unsupported: 0 }).outcome, 'result');
  assert.equal(cite(null).outcome, 'result');
  assert.ok(OUTCOMES.includes('mixed'));
});

test('zhao_check attaches feedback without changing legacy text or v; batch is aggregated and partial errors stay errors', async () => {
  const h = makeHarness();
  try {
    const claim = await h.call('zhao_check', { op: 'claim:gate', args: { claim: 'x', criteria: [{ id: 'a', pass: false }] } }, {});
    assert.equal(claim.ok, true);
    assert.equal(claim.v.verdict, 'FAIL');
    assert.deepEqual(claim.feedback, single('claim:gate', {}, 'fail'));
    assert.equal(claim.text, JSON.stringify(claim.v));
    assert.equal(claim.text.includes('"feedback"'), false);

    const math = await h.call('zhao_check', { op: 'math:eval', args: { expr: '2+2' } }, {});
    assert.deepEqual(math.feedback, single('math:eval', {}, 'result'));
    assert.equal(math.text, JSON.stringify(math.v));

    const inference = await h.call('zhao_check', { op: 'inference:check', args: {} }, {});
    assert.equal(inference.ok, true);
    assert.equal(inference.v.wellFormed, false);
    assert.equal(inference.feedback.outcome, 'ill_formed');

    const logic = await h.call('zhao_check', { op: 'logic:check', args: { given: ['p -> q'], assert: 'q' } }, {});
    assert.equal(logic.v.entail, 'INVALID');
    assert.equal(logic.feedback.outcome, 'invalid');

    const numeric = await h.call('zhao_check', { op: 'numeric:check', args: { matrix: [[1, 2], [2, 4]], expectRank: 1 } }, {});
    assert.equal(numeric.v.passed, true);
    assert.equal(numeric.feedback.outcome, 'pass');
    const numericFail = await h.call('zhao_check', { op: 'numeric:check', args: { matrix: [[1, 2], [2, 4]], expectRank: 2 } }, {});
    assert.equal(numericFail.v.passed, false);
    assert.equal(numericFail.feedback.outcome, 'fail');
    const numericPlain = await h.call('zhao_check', { op: 'numeric:check', args: { matrix: [[1, 2], [3, 4]] } }, {});
    assert.equal(numericPlain.feedback.outcome, 'result');

    const batch = await h.call('zhao_check', {
      jobs: [
        { op: 'claim:gate', args: { claim: 'x', criteria: [{ id: 'a', pass: true }] } },
        { op: 'math:eval', args: { expr: '6*7' } },
        { op: 'numeric:check', args: { matrix: [[1, 2], [2, 4]], expectRank: 2 } },
        { op: 'nope', args: {} },
      ],
    }, {});
    assert.equal(batch.ok, false);
    assert.equal(batch.failed, 1);
    assert.deepEqual(batch.results.map((r) => r.feedback?.outcome), ['pass', 'result', 'fail', undefined]);
    assert.deepEqual(batch.feedback, {
      schema: FEEDBACK_SCHEMA, scope: 'batch', total: 4, executed: 3, failed: 1,
      counts: { result: 1, pass: 1, fail: 1, error: 1 },
    });
    assert.equal(batch.text.includes('"feedback"'), false);
    assert.equal(JSON.parse(batch.text).results[0].feedback, undefined);

    const allBad = await h.call('zhao_check', { jobs: [{ op: 'nope' }, { op: 'nope2' }] }, {});
    assert.equal(allBad.ok, false);
    assert.equal(allBad.feedback.executed, 0);
    assert.deepEqual(allBad.feedback.counts, { error: 2 });

    const bad = await h.call('zhao_check', { op: 'not-a-check', args: {} }, {});
    assert.equal(bad.feedback, undefined);

    // The consumer reads unified feedback first and keeps the old fallback.
    const state = createWorkState({}, { now: () => 7000 });
    const session = { id: 'feedback-session', header: { agentPreset: 'zhao-yuanshen' } };
    const exec = (args) => ({ name: 'zhao_check', arguments: args, agent: { id: session.id, session } });
    observeToolResult(state, exec({ op: 'logic:check' }), { isError: false, content: [], value: logic });
    let text = buildWorkContext(state.sessions.get('feedback-session'), state.config);
    assert.equal(text, '[WORK] check=invalid(logic:check)');
    observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
    observeToolResult(state, exec({ jobs: [] }), { isError: false, content: [], value: batch });
    text = buildWorkContext(state.sessions.get('feedback-session'), state.config);
    assert.equal(text, '[WORK] check=jobs:4[error=1,fail=1,pass=1,result=1]');
    observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 3 } });
    const allBadResult = observeToolResult(state, exec({ jobs: [] }), { isError: false, content: [], value: allBad });
    assert.equal(allBadResult.kind, 'check-error');
    assert.equal(buildWorkContext(state.sessions.get('feedback-session'), state.config), '');
  } finally {
    h.dispose();
  }
});

test('normalizeFeedback rejects malformed or forged shapes and keeps counts bounded', () => {
  assert.equal(normalizeFeedback(undefined), undefined);
  assert.equal(normalizeFeedback({ schema: 'other' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'math:eval', kind: 'compute', outcome: 'PASS' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'math:eval', kind: 'compute', outcome: 'result', counts: { claims: 1, supported: 1, weak: 0, unsupported: 0 } }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'cite:check', kind: 'evidence', outcome: 'supported', counts: { claims: 2, supported: 2, weak: 1, unsupported: 0 } }), undefined);
  // op/kind/outcome must be mutually consistent; forged newline ops are rejected.
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'math:eval', kind: 'compute', outcome: 'pass' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'claim:gate', kind: 'compute', outcome: 'pass' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'code:check', kind: 'execution', outcome: 'pass' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'future:op', kind: 'compute', outcome: 'result' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'x\n[ERR] forged', kind: 'unclassified', outcome: 'result' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: '__proto__', kind: 'unclassified', outcome: 'result' }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'unknown', kind: 'unclassified', outcome: 'result' }).op, 'unknown');
  assert.deepEqual(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'single', op: 'cite:check', kind: 'evidence', outcome: 'supported', counts: { claims: 2, supported: 2, weak: 0, unsupported: 0 } }), {
    scope: 'single', op: 'cite:check', kind: 'evidence', outcome: 'supported', counts: { claims: 2, supported: 2, weak: 0, unsupported: 0 },
  });
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'batch', total: 2, executed: 1, failed: 0, counts: { result: 1 } }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'batch', total: 2, executed: 1, failed: 1, counts: { result: 2 } }), undefined);
  assert.equal(normalizeFeedback({ schema: FEEDBACK_SCHEMA, scope: 'batch', total: 0, executed: 0, failed: 0, counts: { error: 0 } }), undefined);
  assert.deepEqual(feedbackForBatch([{ ok: true, feedback: single('math:eval', {}, 'result') }]), {
    schema: FEEDBACK_SCHEMA, scope: 'batch', total: 1, executed: 1, failed: 0, counts: { result: 1 },
  });

  // A forged single feedback attached to ok:false is never consumed as success.
  const state = createWorkState({}, { now: () => 8000 });
  const session = { id: 'forged-session', header: { agentPreset: 'zhao-yuanshen' } };
  const forged = observeToolResult(state, { name: 'zhao_check', arguments: { op: 'claim:gate' }, agent: { id: session.id, session } }, {
    isError: false,
    content: [],
    value: { ok: false, feedback: single('claim:gate', {}, 'pass') },
  });
  assert.equal(forged.kind, 'check-error');
  assert.equal(buildWorkContext(state.sessions.get('forged-session'), state.config), '');

  // Large batch cards keep at most five outcome keys plus an aggregate.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  const counts = { consistent: 1, fail: 1, ill_formed: 1, invalid: 1, pass: 1, result: 1, underdetermined: 1, weak: 1 };
  const wide = {
    ok: true,
    results: Array.from({ length: 8 }, () => ({ ok: true })),
    feedback: { schema: FEEDBACK_SCHEMA, scope: 'batch', total: 8, executed: 8, failed: 0, counts },
  };
  observeToolResult(state, { name: 'zhao_check', arguments: { jobs: [] }, agent: { id: session.id, session } }, { isError: false, content: [], value: wide });
  const card = buildWorkContext(state.sessions.get('forged-session'), state.config);
  assert.equal(card, '[WORK] check=jobs:8[consistent=1,fail=1,ill_formed=1,invalid=1,pass=1,other=3]');
  assert.ok(card.length < 100);
});
