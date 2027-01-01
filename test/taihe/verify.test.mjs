import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runVerify, VERIFY_OPS } from '../../lib/taihe/verify/index.mjs';

const rejects = async (op, args, pattern) => {
  await assert.rejects(() => runVerify(op, args), pattern);
};

test('math:eval and math:int are exact; bad expressions are rejected', async () => {
  assert.deepEqual(await runVerify('math:eval', { expr: '2^70', dp: 0 }), { value: '1180591620717411303424' });
  assert.equal((await runVerify('math:eval', { expr: '0.1 + 0.2', dp: 1 })).value, '0.3');
  await rejects('math:eval', { expr: '1 / 0' }, /divide by zero/);
  await rejects('math:eval', { expr: 'sqrt(-1)' }, /sqrt/);
  assert.equal((await runVerify('math:int', { op: 'mod', a: -10, b: 3 })).value, '2');
  assert.equal((await runVerify('math:int', { op: 'gcd', a: 48, b: 18 })).value, '6');
  assert.equal((await runVerify('math:int', { op: 'comb', a: 5, b: 2 })).value, '10');
  assert.equal((await runVerify('math:int', { op: 'base', a: 255, base: 16 })).value, 'FF');
  await rejects('math:int', { op: 'nope', a: 1 }, /unknown op/);
});

test('math:stats/unit/hash/date give bounded deterministic outputs', async () => {
  const stats = await runVerify('math:stats', { xs: [1, 2, 3, 4], dp: 6 });
  assert.equal(stats.mean, '2.5');
  assert.equal(stats.median, '2.5');
  assert.equal(stats.stdev, '1.118034');
  assert.deepEqual(await runVerify('math:unit', { qty: '1', from: 'km', to: 'm' }), { family: 'length', from: 'km', to: 'm', value: '1000' });
  await rejects('math:unit', { qty: '1', from: 'kg', to: 'm' }, /.+/);
  assert.equal((await runVerify('math:hash', { algo: 'sha256', data: 'abc' })).digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  await rejects('math:hash', { algo: 'shake128', data: 'abc' }, /algo/);
  const date = await runVerify('math:date', { iso: '2026-01-31', add: '1 d' });
  assert.equal(date.utc, '2026-02-01T00:00:00.000Z');
  await rejects('math:date', { iso: '2026-01-31', days: 1 }, /unknown args/);
  await rejects('math:date', {}, /needs iso/);
});

test('logic:check returns VALID/INVALID with a counterexample and flags inconsistent premises', async () => {
  const valid = await runVerify('logic:check', { given: ['p -> q', 'p'], assert: 'q' });
  assert.equal(valid.entail, 'VALID');
  assert.equal(valid.consistent, true);
  assert.equal(valid.counterexample, undefined);
  const invalid = await runVerify('logic:check', { given: ['p -> q'], assert: 'q' });
  assert.equal(invalid.entail, 'INVALID');
  assert.ok(invalid.counterexample);
  const contradiction = await runVerify('logic:check', { given: ['p', '!p'], assert: 'q' });
  assert.equal(contradiction.consistent, false);
  assert.match(contradiction.entail, /VACUOUS/);
  await rejects('logic:check', { given: ['p ->'], assert: 'q' }, /.+/);
  await rejects('logic:check', { given: [Array.from({ length: 17 }, (_, i) => `p${i}`).join(' & ')], assert: 'p0' }, /atom explosion/);
});

test('logic:syllogism checks categorical validity, countermodels and existential import', async () => {
  const barbara = await runVerify('logic:syllogism', {
    premises: ['All M are P', 'All S are M'],
    conclusion: 'All S are P',
  });
  assert.equal(barbara.verdict, 'VALID');
  assert.equal(barbara.valid, true);
  assert.equal(barbara.premisesConsistent, true);
  assert.equal(barbara.existentialImport, false);
  assert.equal(barbara.counterRegionPatternCount, 0);
  assert.equal(barbara.entail, 'VALID');
  assert.deepEqual(barbara.terms, ['M', 'P', 'S']);

  const undistributedMiddle = await runVerify('logic:syllogism', {
    premises: [
      { quantifier: 'all', subject: 'P', predicate: 'M' },
      { quantifier: 'all', subject: 'S', predicate: 'M' },
    ],
    conclusion: { quantifier: 'all', subject: 'S', predicate: 'P' },
  });
  assert.equal(undistributedMiddle.verdict, 'INVALID');
  assert.equal(undistributedMiddle.entail, 'INVALID');
  assert.ok(undistributedMiddle.regionPatternCount > 0);
  assert.ok(undistributedMiddle.counterRegionPatternCount > 0);
  assert.ok(undistributedMiddle.countermodel.domain.length > 0);
  assert.equal(undistributedMiddle.countermodel.falseConclusion, 'All S are P');

  const barbariModern = await runVerify('logic:syllogism', {
    premises: ['All M are P', 'All S are M'],
    conclusion: 'Some S are P',
  });
  assert.equal(barbariModern.verdict, 'INVALID');
  assert.equal(barbariModern.countermodel.domain.length > 0, true, 'countermodel should be nonempty and illustrative');
  const model = barbariModern.countermodel.extensions;
  assert.deepEqual(model.S, []);
  assert.equal(model.M.every((x) => model.P.includes(x)), true, 'All M are P holds in the witness');
  assert.equal(model.S.every((x) => model.M.includes(x)), true, 'All S are M holds vacuously in the witness');
  assert.equal(model.S.some((x) => model.P.includes(x)), false, 'Some S are P is false in the witness');
  const barbariTraditional = await runVerify('logic:syllogism', {
    premises: ['All M are P', 'All S are M'],
    conclusion: 'Some S are P',
    existentialImport: true,
  });
  assert.equal(barbariTraditional.verdict, 'VALID');
  assert.equal(barbariTraditional.entail, 'VALID');

  const importedContradiction = await runVerify('logic:syllogism', {
    premises: ['No S are S', 'All S are M'],
    conclusion: 'All M are P',
    existentialImport: true,
  });
  assert.equal(importedContradiction.verdict, 'PREMISES-CONTRADICTION');
  assert.equal(importedContradiction.valid, null);
  assert.equal(importedContradiction.premisesConsistent, false);
  assert.match(importedContradiction.entail, /VACUOUS/);

  await rejects('logic:syllogism', { premises: ['All S are P'], conclusion: 'All S are P' }, /exactly two premises/);
  await rejects('logic:syllogism', { premises: ['All S are P', 'All P are M'], conclusion: 'All S are X' }, /exactly three distinct terms/);
  await rejects('logic:syllogism', { premises: ['All S are P', 'Some M are S'], conclusion: 'Some M are P', existentialImport: 'yes' }, /boolean/);
  await rejects('logic:syllogism', { premises: ['All S are P', 'All M are S'], conclusion: 'All M are P', votes: 2 }, /unknown args/);
  await rejects('logic:syllogism', { premises: ['Every S is P', 'No M is S'], conclusion: 'No M is P', extra: true }, /unknown args/);
  await rejects('logic:syllogism', { premises: ['All S are not P', 'Some S are S'], conclusion: 'No S are P' }, /starts with "not"/);
  await rejects('logic:syllogism', { premises: ['All cats that are black are animals', 'All cats that are black are animals'], conclusion: 'All cats that are black are animals' }, /contains "is\/are"/);
  const folded = await runVerify('logic:syllogism', { premises: ['All Σ are B', 'All ς are C'], conclusion: 'All B are C' });
  assert.equal(folded.terms.length, 3, 'sigma and final sigma are the same term');
  assert.equal(folded.verdict, 'INVALID');
});

test('cite:check supports quoted text, flags missing numbers, and bounds file reads', async () => {
  const source = { name: 'inline', text: 'Alpha beta gamma reports 42 units at 2026-01-02. Maximum observed value is 99.' };
  const supported = await runVerify('cite:check', { claims: [{ id: 'c1', text: 'Alpha beta reports 42 units' }], source });
  assert.equal(supported.claims[0].verdict, 'SUPPORTED');
  const absentNumber = await runVerify('cite:check', { claims: [{ id: 'c2', text: 'Alpha beta reports 123.45 units' }], source });
  assert.equal(absentNumber.claims[0].verdict, 'UNSUPPORTED:number-absent');
  const superlative = await runVerify('cite:check', { claims: [{ id: 'c3', text: '最大观察值是 120' }], source });
  assert.match(superlative.claims[0].verdict, /CONTRADICTED:superlative-max/);
  await rejects('cite:check', { claims: ['x'], source: { path: 'C:/definitely/not/a/real/file' } }, /.+/);
  await rejects('cite:check', { claims: [], source }, /non-empty/);
});

test('code:check validates syntax and trusted runs; run is explicit', async () => {
  const ok = await runVerify('code:check', { lang: 'js', code: 'export const x = 1 + 1;' });
  assert.equal(ok.syntax.ok, true);
  assert.equal(ok.run, undefined);
  assert.equal(ok.file, 'generated/Prog.mjs');
  assert.match(ok.scratch, /removed before return/);
  const bad = await runVerify('code:check', { lang: 'js', code: 'const = ;' });
  assert.equal(bad.syntax.ok, false);
  const ran = await runVerify('code:check', { lang: 'js', code: 'console.log(6 * 7);', run: true });
  assert.equal(ran.syntax.ok, true);
  assert.equal(ran.run.exit, 0);
  assert.equal(ran.run.out, '42');
  await rejects('code:check', { lang: 'cobol', code: 'x' }, /unknown lang/);
});

test('code:check removes its private scratch directory on success, syntax failure, and trusted run', async () => {
  const scratch = () => new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('sop-')));
  const before = scratch();
  const good = await runVerify('code:check', { lang: 'js', code: 'export const answer = 42;' });
  const bad = await runVerify('code:check', { lang: 'js', code: 'const = ;' });
  const ran = await runVerify('code:check', { lang: 'js', code: 'console.log(40 + 2);', run: true });
  assert.equal(good.syntax.ok, true);
  assert.equal(bad.syntax.ok, false);
  assert.equal(ran.run.out, '42');
  const leaked = [...scratch()].filter((name) => !before.has(name));
  assert.deepEqual(leaked, [], 'no sop-* scratch directory may survive a code:check call');
  for (const result of [good, bad, ran]) assert.equal(path.isAbsolute(result.file), false);
});

test('claim:gate: PASS only when all required criteria and anchors pass; tolerance is two-sided', async () => {
  const pass = await runVerify('claim:gate', {
    claim: 'two-sided within',
    criteria: [{ id: 'within', mode: 'within', value: 10, target: 9, tolerance: 1, anchorPass: true, anchorRequired: true }],
  });
  assert.equal(pass.verdict, 'PASS');
  const fail = await runVerify('claim:gate', {
    claim: 'just outside',
    criteria: [{ id: 'within', mode: 'within', value: 10.0001, target: 9, tolerance: 1, anchorPass: true, anchorRequired: true }],
  });
  assert.equal(fail.verdict, 'FAIL');
  const missing = await runVerify('claim:gate', {
    claim: 'missing evidence',
    criteria: [{ id: 'a', pass: true }, { id: 'b', pass: null }, { id: 'c', mode: 'within', value: 1, target: 1, tolerance: 0, anchorRequired: true }],
  });
  assert.equal(missing.verdict, 'INCONCLUSIVE');
  const failBeatsMissing = await runVerify('claim:gate', {
    claim: 'failure dominates',
    criteria: [{ id: 'a', pass: false }, { id: 'b', pass: null }],
  });
  assert.equal(failBeatsMissing.verdict, 'FAIL');
  const noAnchor = await runVerify('claim:gate', {
    claim: 'optional anchor omitted',
    criteria: [{ id: 'a', pass: true }],
  });
  assert.equal(noAnchor.verdict, 'PASS');
  const forcedMissing = await runVerify('claim:gate', {
    claim: 'unlisted required id',
    criteria: [{ id: 'a', pass: true }],
    requiredIds: ['a', 'b'],
  });
  assert.equal(forcedMissing.verdict, 'INCONCLUSIVE');
  assert.equal(forcedMissing.required.total, 2);
  await rejects('claim:gate', { claim: 'x', criteria: [{ id: 'a', pass: true, mode: 'min' }] }, /不能同时/);
});

test('claim:gate strict adds self-declared scope/source without changing legacy calls', async () => {
  const criteria = [{ id: 'invertible', pass: true }];
  const legacy = await runVerify('claim:gate', { claim: 'legacy call', criteria });
  assert.equal(legacy.verdict, 'PASS');
  assert.equal(Object.hasOwn(legacy, 'strict'), false);
  assert.equal(Object.hasOwn(legacy, 'scope'), false);

  const scope = { quantifier: 'forall', domain: 'full Hilbert space' };
  const source = { kind: 'proved-here', ref: 'note.md' };
  const strictPass = await runVerify('claim:gate', {
    claim: 'scoped pass', criteria, strict: true, scope, source, assumptions: ['H is Hermitian'],
  });
  assert.equal(strictPass.verdict, 'PASS');
  assert.equal(strictPass.strict, true);
  assert.deepEqual(strictPass.scope, scope);
  assert.deepEqual(strictPass.source, source);
  assert.deepEqual(strictPass.assumptions, ['H is Hermitian']);
  assert.equal(Object.hasOwn(strictPass, 'metadataBlockers'), false);

  // A self-declared field that is missing, blank or outside the enum blocks PASS.
  const bare = await runVerify('claim:gate', { claim: 'bare strict', criteria, strict: true });
  assert.equal(bare.verdict, 'INCONCLUSIVE');
  assert.equal(bare.claim, 'bare strict');
  assert.equal(bare.criteria[0].status, 'PASS');
  assert.match(bare.metadataBlockers.join(';'), /scope/);
  assert.match(bare.metadataBlockers.join(';'), /source/);
  assert.match(bare.next, /do not report PASS/);

  const badValues = await runVerify('claim:gate', {
    claim: 'bad values', criteria, strict: true,
    scope: { quantifier: 'all', domain: '  ' }, source: { kind: 'trust-me' }, assumptions: ['ok', 7],
  });
  assert.equal(badValues.verdict, 'INCONCLUSIVE');
  assert.equal(badValues.metadataBlockers.length, 4);
  assert.deepEqual(badValues.scope, { quantifier: 'all', domain: '  ' });
  assert.deepEqual(badValues.source, { kind: 'trust-me' });

  // Failure of a required criterion still dominates missing metadata.
  const failed = await runVerify('claim:gate', {
    claim: 'failed criterion', criteria: [{ id: 'invertible', pass: false }], strict: true,
  });
  assert.equal(failed.verdict, 'FAIL');
  assert.ok(failed.metadataBlockers.length > 0);

  // Without strict the new fields are only echoed; the legacy verdict is unchanged.
  const loose = await runVerify('claim:gate', {
    claim: 'not strict', criteria, scope: { quantifier: 'exists' },
  });
  assert.equal(loose.verdict, 'PASS');
  assert.deepEqual(loose.scope, { quantifier: 'exists' });
  assert.equal(Object.hasOwn(loose, 'strict'), false);
  const explicitFalse = await runVerify('claim:gate', { claim: 'false', criteria, strict: false });
  assert.equal(explicitFalse.verdict, 'PASS');
  assert.equal(explicitFalse.strict, false);

  await rejects('claim:gate', { claim: 'x', criteria, strict: 'yes' }, /strict 必须是 boolean/);
  await rejects('claim:gate', { claim: 'x', criteria, strict: true, other: 1 }, /未知参数/);
});

test('risk:audit refuses to pass catastrophic downside despite positive mean', async () => {
  const catastrophic = await runVerify('risk:audit', { values: [100, 100, 100, 100, 100, 100, 100, 100, 100, -50], maxLoss: 10 });
  assert.ok(catastrophic.mean > 0);
  assert.equal(catastrophic.worst, -50);
  assert.equal(catastrophic.verdict, 'FAIL');
  const pass = await runVerify('risk:audit', { values: [3, 2, -1], maxLoss: 1, minWinRate: 0.6 });
  assert.equal(pass.verdict, 'PASS');
  const profileOnly = await runVerify('risk:audit', { values: [1, 2, 3] });
  assert.equal(profileOnly.verdict, 'PROFILE_ONLY');
  await rejects('risk:audit', { values: [] }, /non-empty/);
  await rejects('risk:audit', { values: [1, 2], baseline: [1] }, /equal length/);
});

test('team:plan is a bounded heuristic and defaults to solo for low-ambiguity self-verifiable work', async () => {
  const solo = await runVerify('team:plan', { lowAmbiguity: true, selfVerifiable: true });
  assert.equal(solo.agents, 1);
  assert.equal(solo.spawn, 0);
  assert.equal(solo.blackboard, 'unnecessary');
  const complex = await runVerify('team:plan', { lowAmbiguity: false, selfVerifiable: false, independentChecks: 2, distinctWorkstreams: 3, highRisk: true });
  assert.equal(complex.agents, 3);
  assert.equal(complex.spawn, 2);
  assert.ok(complex.caveats.some((line) => /not a quality guarantee/i.test(line)));
  await rejects('team:plan', { lowAmbiguity: true, selfVerifiable: true, independentChecks: 4 }, /0\.\.3/);
  await rejects('team:plan', { highRisk: 'yes' }, /boolean/);
});

test('inference:check separates formal validity from truth and diagnoses counterexamples', async () => {
  const good = await runVerify('inference:check', {
    subject: 'sound', sadhya: 'impermanent', hetu: 'produced',
    pakshadharmata: true, pakshaBasis: 'produced by causes', vyapti: 'whatever is produced is impermanent', vyaptiBasis: 'pot etc.; no known counterexample',
    examples: [{ case: 'pot', hasHetu: true, hasSadhya: true }],
  });
  assert.equal(good.wellFormed, true);
  assert.equal(good.counterexampleCount, 0);
  const counterexample = await runVerify('inference:check', {
    subject: 'sound', sadhya: 'impermanent', hetu: 'produced',
    pakshadharmata: true, pakshaBasis: 'b', vyapti: 'v', vyaptiBasis: 'vb',
    examples: [{ case: 'pot', hasHetu: true, hasSadhya: true }, { case: 'eternal-sound', hasHetu: true, hasSadhya: false }],
  });
  assert.equal(counterexample.wellFormed, false);
  assert.equal(counterexample.counterexampleCount, 1);
  const negativeOnly = await runVerify('inference:check', {
    subject: 's', sadhya: 'p', hetu: 'h', pakshadharmata: true, pakshaBasis: 'b', vyapti: 'v', vyaptiBasis: 'vb',
    examples: [{ case: 'void', hasHetu: false, hasSadhya: false }],
  });
  assert.equal(negativeOnly.wellFormed, true);
  assert.equal(negativeOnly.witness.kind, 'negative');
  const bad = await runVerify('inference:check', { subject: 's', sadhya: 's', hetu: 'h', pakshadharmata: false, examples: [] });
  assert.equal(bad.wellFormed, false);
  assert.ok(bad.defects.length >= 4);
});

test('change:lens and change:diff expose arithmetic shape without pretending to predict', async () => {
  const lens = await runVerify('change:lens', { topic: 'tool count' });
  assert.equal(lens.schema, 'dsh.change-lens/v1');
  assert.equal(lens.steps.length, 6);
  assert.ok(lens.boundaries.some((line) => /not predictions/i.test(line)));
  const diff = await runVerify('change:diff', { values: [1, 2, 4, 8] });
  assert.deepEqual(diff.delta, [1, 2, 4]);
  assert.deepEqual(diff.second_difference, [1, 2]);
  assert.ok(diff.events.some((entry) => entry.type === 'convex_or_accelerating'));
  await rejects('change:diff', { values: [1, 2] }, /length >= 3/);
  await rejects('change:diff', { values: [1, 2, 3], times: [0, 0, 1] }, /strictly increasing/);
});

test('VERIFY_OPS exposes only the curated set; unknown op fails clearly', async () => {
  assert.equal(VERIFY_OPS.length, 18);
  assert.ok(VERIFY_OPS.includes('claim:gate'));
  assert.ok(VERIFY_OPS.includes('logic:syllogism'));
  assert.ok(VERIFY_OPS.includes('cipher:substitution'));
  assert.ok(VERIFY_OPS.includes('numeric:check'));
  assert.ok(!VERIFY_OPS.includes('web:search'));
  await rejects('web:search', {}, /unknown op/);
});

test('cipher:substitution checks alignment and one-to-one consistency without solving', async () => {
  const consistent = await runVerify('cipher:substitution', {
    ciphertext: 'ABC AB',
    candidatePlaintext: 'XYZ XY',
  });
  assert.equal(consistent.verdict, 'CONSISTENT');
  assert.equal(consistent.complete, true);
  assert.equal(consistent.positions.ignored, 1);
  assert.equal(consistent.positions.compared, 5);
  assert.deepEqual(consistent.mapping.map((entry) => [entry.cipherSymbol, entry.plaintext, entry.count]), [
    ['A', 'X', 2],
    ['B', 'Y', 2],
    ['C', 'Z', 1],
  ]);
  assert.deepEqual(consistent.conflicts, []);
  assert.equal(consistent.conflictCount, 0);
  assert.equal(consistent.caveats.some((line) => /not proof/i.test(line)), true);
  assert.equal(consistent.caveats.some((line) => /ASCII space/.test(line)), true);

  const conflict = await runVerify('cipher:substitution', { ciphertext: 'ABA', candidatePlaintext: 'XYZ' });
  assert.equal(conflict.verdict, 'INCONSISTENT');
  assert.equal(conflict.conflictCount, 1);
  assert.equal(conflict.conflictCounts['mapping-conflict'], 1);
  assert.deepEqual(conflict.conflicts[0].positions, [1, 3]);
  assert.equal(conflict.complete, false);

  const collision = await runVerify('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XX' });
  assert.equal(collision.verdict, 'INCONSISTENT');
  assert.equal(collision.conflictCounts['mapping-collision'], 1);
  assert.deepEqual(collision.conflicts[0].positions, [1, 2]);

  const alignment = await runVerify('cipher:substitution', { ciphertext: 'A B', candidatePlaintext: 'XYZ' });
  assert.equal(alignment.verdict, 'INCONSISTENT');
  assert.equal(alignment.conflictCounts['alignment-conflict'], 1);

  const length = await runVerify('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XYZ' });
  assert.equal(length.verdict, 'INCONSISTENT');
  assert.equal(length.conflictCounts['length-mismatch'], 1);
  assert.equal(length.complete, false);

  const partial = await runVerify('cipher:substitution', {
    ciphertext: 'ABC',
    candidatePlaintext: 'XY?',
    unknownMarker: '?',
  });
  assert.equal(partial.verdict, 'CONSISTENT');
  assert.equal(partial.consistent, true);
  assert.equal(partial.complete, false);
  assert.equal(partial.incompleteReason, 'unknown-markers');
  assert.equal(partial.positions.unknown, 1);
  assert.deepEqual(partial.unmappedCipherSymbols, [{ symbol: 'C', count: 1 }]);

  const customIgnored = await runVerify('cipher:substitution', {
    ciphertext: 'A-B',
    candidatePlaintext: 'X-Y',
    ignoredSymbols: '-',
  });
  assert.equal(customIgnored.verdict, 'CONSISTENT');
  assert.equal(customIgnored.positions.ignored, 1);
  assert.equal(customIgnored.complete, true);

  const ignoredOnly = await runVerify('cipher:substitution', { ciphertext: '   ', candidatePlaintext: '   ' });
  assert.equal(ignoredOnly.verdict, 'UNDERDETERMINED');
  assert.equal(ignoredOnly.consistent, null);
  assert.equal(ignoredOnly.complete, false);
  assert.equal(ignoredOnly.incompleteReason, 'no-compared-symbols');
  assert.equal(ignoredOnly.positions.compared, 0);

  const unknownOnly = await runVerify('cipher:substitution', {
    ciphertext: 'ABC',
    candidatePlaintext: '???',
    unknownMarker: '?',
  });
  assert.equal(unknownOnly.verdict, 'UNDERDETERMINED');
  assert.equal(unknownOnly.consistent, null);
  assert.equal(unknownOnly.complete, false);
  assert.equal(unknownOnly.incompleteReason, 'no-compared-symbols');
  assert.equal(unknownOnly.mapping.length, 0);
  assert.deepEqual(unknownOnly.unmappedCipherSymbols, [
    { symbol: 'A', count: 1 }, { symbol: 'B', count: 1 }, { symbol: 'C', count: 1 },
  ]);

  // A custom ignoredSymbols list replaces, rather than extends, the default whitespace set.
  const customReplacesDefault = await runVerify('cipher:substitution', {
    ciphertext: 'A B',
    candidatePlaintext: 'X Y',
    ignoredSymbols: '-',
  });
  assert.equal(customReplacesDefault.verdict, 'CONSISTENT');
  assert.equal(customReplacesDefault.positions.ignored, 0);
  assert.deepEqual(customReplacesDefault.mapping.find((entry) => entry.cipherSymbol === ' '), {
    cipherSymbol: ' ', plaintext: ' ', count: 1, firstPosition: 2,
  });
  const spaceSingleSide = await runVerify('cipher:substitution', { ciphertext: 'A B', candidatePlaintext: 'XY' });
  assert.equal(spaceSingleSide.verdict, 'INCONSISTENT');
  assert.equal(spaceSingleSide.conflictCounts['length-mismatch'], 1);
  assert.deepEqual(spaceSingleSide.unmappedCipherSymbols, [{ symbol: 'A', count: 1 }, { symbol: 'B', count: 1 }]);

  const truncated = await runVerify('cipher:substitution', {
    ciphertext: 'A'.repeat(25),
    candidatePlaintext: 'ABCDEFGHIJKLMNOPQRSTUVWXY',
  });
  assert.equal(truncated.verdict, 'INCONSISTENT');
  assert.equal(truncated.conflicts.length, 20);
  assert.equal(truncated.conflictCount, 24);

  const astral = await runVerify('cipher:substitution', { ciphertext: '𐐷A', candidatePlaintext: '𐐸B' });
  assert.equal(astral.verdict, 'CONSISTENT');
  assert.equal(astral.codePoints.ciphertext, 2);
  assert.equal(astral.mapping[0].cipherSymbol, '𐐷');

  await rejects('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XY', solve: true }, /unknown args/);
  await rejects('cipher:substitution', { ciphertext: '', candidatePlaintext: '' }, /non-empty/);
  await rejects('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 12 }, /strings/);
  await rejects('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XY', ignoredSymbols: null }, /must be a string/);
  await rejects('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XY', unknownMarker: '??' }, /one Unicode code point/);
  await rejects('cipher:substitution', { ciphertext: 'AB', candidatePlaintext: 'XY', unknownMarker: '' }, /one Unicode code point/);
  await rejects('cipher:substitution', { ciphertext: 'A B', candidatePlaintext: 'X Y', unknownMarker: ' ' }, /must not be in ignoredSymbols/);
  await rejects('cipher:substitution', {
    ciphertext: 'A?B', candidatePlaintext: 'X?Y', unknownMarker: '?', ignoredSymbols: '?',
  }, /must not be in ignoredSymbols/);
  await rejects('cipher:substitution', { ciphertext: 'A'.repeat(20001), candidatePlaintext: 'B'.repeat(20001) }, /20000/);

  const atLimit = await runVerify('cipher:substitution', { ciphertext: 'A'.repeat(20000), candidatePlaintext: 'B'.repeat(20000) });
  assert.equal(atLimit.verdict, 'CONSISTENT');
  assert.equal(atLimit.codePoints.ciphertext, 20000);
});
