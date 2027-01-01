import assert from 'node:assert/strict';
import test from 'node:test';
import { runCheck } from '../lib/check.js';
import { checkNumeric } from '../lib/taihe/verify/numeric.mjs';

test('bayes:update exposes posterior range and direction', () => {
  const value = runCheck('bayes:update', {
    prior: { lo: 0.4, hi: 0.4 },
    likelihood: { ifTrue: { lo: 0.8, hi: 0.8 }, ifFalse: { lo: 0.2, hi: 0.2 } },
  });
  assert.equal(value.direction, 'supports');
  assert.ok(Math.abs(value.posterior.hi - 0.727273) < 1e-5);
  assert.match(value.note, /条件有效/);
  const wide = runCheck('bayes:update', {
    prior: { lo: 0.4, hi: 0.6 },
    likelihood: { ifTrue: { lo: 0.6, hi: 0.8 }, ifFalse: { lo: 0.2, hi: 0.4 } },
  });
  assert.equal(wide.direction, 'inconclusive');
  assert.ok(wide.posterior.lo <= 0.5 && wide.posterior.hi >= 0.857);
});

test('calibration:score computes Brier, base rate and skill without claiming truth', () => {
  const value = runCheck('calibration:score', {
    forecasts: [
      { probability: 0.7, outcome: true },
      { probability: 0.3, outcome: false },
    ],
  });
  assert.equal(value.n, 2);
  assert.equal(value.brier, 0.09);
  assert.equal(value.baseRateBrier, 0.25);
  assert.equal(value.skillScore, 0.64);
  assert.match(value.note, /自报/);
  assert.throws(() => runCheck('calibration:score', { forecasts: [] }), /at least 1|needs at least/);
});

test('check tool rejects unknown shape fields and invalid ranges', () => {
  assert.throws(() => runCheck('bayes:update', {
    prior: { lo: 0.8, hi: 0.2 },
    likelihood: { ifTrue: { lo: 0.8, hi: 0.8 }, ifFalse: { lo: 0.2, hi: 0.2 } },
  }), /lo ≤ hi/);
  assert.throws(() => runCheck('bayes:update', {
    prior: { lo: 0.4, hi: 0.4 },
    likelihood: { ifTrue: { lo: 0, hi: 0 }, ifFalse: { lo: 0, hi: 0 } },
  }), /zero under both/);
  assert.throws(() => runCheck('bayes:update', {
    prior: { lo: 0.4, hi: 0.4 },
    likelihood: { ifTrue: { lo: 0.8, hi: 0.8 }, ifFalse: { lo: 0.2, hi: 0.2 } },
    extra: 1,
  }), /unknown field/);
});

test('numeric:check gives exact rank, determinant and a null vector for rational matrices', () => {
  const singular = checkNumeric({
    matrix: [[1, 2, 3], [4, 5, 6], [7, 8, 9]],
    expectRank: 2,
    expectNullity: 1,
    expectInvertible: false,
  });
  assert.equal(singular.rank, 2);
  assert.equal(singular.nullity, 1);
  assert.equal(singular.determinant, '0');
  assert.deepEqual(singular.nullvector, ['1', '-2', '1']);
  assert.equal(singular.passed, true);

  const invertible = checkNumeric({ matrix: [[2, 0], [0, 3]], expectInvertible: true });
  assert.equal(invertible.rank, 2);
  assert.equal(invertible.determinant, '6');
  assert.equal(invertible.nullvector, undefined);
  assert.equal(invertible.passed, true);

  const witness = checkNumeric({
    matrix: [['1/10', '2/10'], ['2/10', '4/10']],
    witness: ['-2', '1'],
    expectWitnessZero: true,
    expectNullity: 1,
  });
  assert.equal(witness.rank, 1);
  assert.equal(witness.witness.zero, true);
  assert.equal(witness.passed, true);
});

test('numeric:check rejects unsafe sizes, malformed entries and impossible zero denominators', () => {
  assert.throws(() => checkNumeric({ matrix: Array.from({ length: 7 }, () => Array(7).fill(0)) }), /1\.\.6 rows/);
  assert.throws(() => checkNumeric({ matrix: [[1, 2], [3]] }), /rectangular/);
  assert.throws(() => checkNumeric({ matrix: [[1 / 0]] }), /finite/);
  assert.throws(() => checkNumeric({ matrix: [['1/0']] }), /zero denominator/);
  assert.throws(() => checkNumeric({ matrix: [[1, 2]], witness: [1] }), /length 2/);
});
