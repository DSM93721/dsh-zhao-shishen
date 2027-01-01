import assert from 'node:assert/strict';
import test from 'node:test';
import { runCheck } from '../lib/check.js';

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
