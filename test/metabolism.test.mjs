import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMetabolismFeatures,
  createBurnModel,
  createMetabolismState,
  DEFAULT_METABOLISM_CONFIG,
  formatMetabolismReport,
  METABOLISM_FEATURE_NAMES,
  normalizeMetabolismConfig,
  observeMetabolism,
  predictBurn,
  updateBurnModel,
} from '../lib/metabolism.js';

test('metabolism config contains estimator settings only and rejects quota keys', () => {
  assert.deepEqual(normalizeMetabolismConfig({}), { ...DEFAULT_METABOLISM_CONFIG });
  assert.throws(() => normalizeMetabolismConfig({ floor: 0.2 }), /budgets\/floors/);
  assert.throws(() => normalizeMetabolismConfig({ budgetTokens: 1000 }), /unknown config key/);
  assert.throws(() => normalizeMetabolismConfig({ maxTokens: 100 }), /unknown config key/);
  assert.throws(() => normalizeMetabolismConfig({ confidence: 0.5 }), /confidence/);
  assert.throws(() => normalizeMetabolismConfig({ forgetting: 0.5 }), /forgetting/);
  assert.throws(() => normalizeMetabolismConfig({ priorSd: 0 }), /priorSd/);
  assert.throws(() => normalizeMetabolismConfig({ hysteresisSteps: 0 }), /hysteresisSteps/);
  assert.throws(() => normalizeMetabolismConfig({ maxGroups: 0 }), /maxGroups/);
  assert.throws(() => normalizeMetabolismConfig(null), /config must be an object/);
});

test('feature construction normalizes optional collaboration signals to a fixed vector', () => {
  const features = buildMetabolismFeatures({
    pressure: 0.4,
    previousBurn: 0.05,
    recentRate: 0.04,
    teamLoad: 0.2,
    taskLoad: 0.3,
    errorRate: 0.1,
  });
  assert.equal(features.length, METABOLISM_FEATURE_NAMES.length);
  assert.deepEqual(features, [1, 0.4, 0.05, 0.04, 0.2, 0.3, 0.1]);
  assert.deepEqual(buildMetabolismFeatures({ pressure: 0 }), [1, 0, 0, 0, 0, 0, 0]);
  assert.throws(() => buildMetabolismFeatures({ pressure: 1.2 }), /pressure/);
  assert.throws(() => buildMetabolismFeatures({ pressure: 0.5, teamLoad: 1.2 }), /teamLoad/);
  assert.throws(() => buildMetabolismFeatures({ pressure: 0.5, previousBurn: -1 }), /previousBurn/);
});

test('burn model learns from feedback with a zero behavioral prior and narrows its interval', () => {
  const model = createBurnModel({ priorSd: 0.05, initialNoise: 0.001, forgetting: 1, processNoise: 0 });
  const features = buildMetabolismFeatures({
    pressure: 0.5,
    previousBurn: 0.05,
    recentRate: 0.04,
    teamLoad: 0.2,
    taskLoad: 0.3,
    errorRate: 0.1,
  });
  const before = predictBurn(model, features);
  assert.equal(model.samples, 0);
  assert.deepEqual(model.beta, new Array(METABOLISM_FEATURE_NAMES.length).fill(0));
  assert.ok(before.step.hi > 0.05);
  for (let index = 0; index < 80; index += 1) updateBurnModel(model, features, 0.06);
  const after = predictBurn(model, features);
  assert.equal(model.samples, 80);
  assert.ok(after.step.mean > 0.04 && after.step.mean < 0.08);
  assert.ok(after.step.hi - after.step.lo < before.step.hi - before.step.lo);
  assert.ok(after.step.lo >= 0);
  assert.ok(after.step.hi >= after.step.lo);

  const one = predictBurn(model, features, { horizon: 1 });
  const two = predictBurn(model, features, { horizon: 2 });
  assert.ok(Math.abs(two.mean - 2 * one.mean) < 1e-12);
  assert.ok(two.hi > one.hi);
  assert.throws(() => updateBurnModel(model, features, -0.01), /nonnegative/);
  assert.throws(() => updateBurnModel(model, features, Number.NaN), /finite/);
  assert.throws(() => predictBurn(model, features, { horizon: 0 }), /horizon/);
});

function observation(contextWindow, pressure, extra = {}) {
  return {
    contextWindow,
    usedTokens: pressure * contextWindow,
    ...extra,
  };
}

test('observe keeps a baseline, learns subsequent steps, and reports changing dynamic limits', () => {
  const state = createMetabolismState({
    hysteresisSteps: 1,
    priorSd: 0.02,
    initialNoise: 0.0001,
    confidence: 0.9,
  });
  const group = 'model-a/zhao/1m';
  const W = 1_000_000;
  const first = observeMetabolism(state, group, observation(W, 0.35, {
    teamLoad: 0.1,
    taskLoad: 0.2,
    errorRate: 0.02,
  }));
  assert.equal(first.samples, 0);
  assert.equal(first.observations, 1);
  assert.equal(first.observedBurn, null);
  assert.equal(first.zone, first.rawZone);
  assert.ok(Math.abs(first.floor - first.burn.hi) < 1e-12);
  assert.ok(Math.abs(first.budget.lo - Math.max(0, first.reserve - first.floor)) < 1e-12);
  assert.ok(Math.abs(first.budget.hi - first.budget.lo) < 1e-12);

  const floors = new Set();
  const budgets = new Set();
  for (let index = 0; index < 90; index += 1) {
    const team = 0.1 + 0.7 * (index / 90);
    const task = 0.2 + 0.5 * ((index * 3 % 90) / 90);
    const error = 0.02 + 0.05 * ((index * 7 % 90) / 90);
    const pressure = 0.35 + 0.3 * ((index * 11 % 90) / 90);
    const target = 0.012 + 0.03 * team + 0.02 * task + 0.01 * error;
    const report = observeMetabolism(state, group, observation(W, pressure, {
      observedTokens: W * target,
      teamLoad: team,
      taskLoad: task,
      errorRate: error,
    }));
    floors.add(Math.round(report.floor * 1e6));
    budgets.add(Math.round(report.budget.lo * 1e6));
    if (index === 0) {
      assert.equal(report.samples, 1);
      assert.ok(report.observedBurn > 0);
    }
  }
  assert.ok(floors.size > 1, 'the floor must be computed from state, not held fixed');
  assert.ok(budgets.size > 1, 'the budget must be computed from state, not held fixed');
  const entry = state.groups.get(group);
  assert.ok(entry.model.samples >= 90);
  assert.ok(entry.model.beta.some((value) => Math.abs(value) > 1e-6));

  const low = observeMetabolism(state, group, observation(W, 0.2, {
    teamLoad: 0.1,
    taskLoad: 0.2,
    errorRate: 0.02,
  }));
  const high = observeMetabolism(state, group, observation(W, 0.8, {
    teamLoad: 0.1,
    taskLoad: 0.2,
    errorRate: 0.02,
  }));
  assert.ok(low.reserve > high.reserve);
  assert.ok(low.budget.lo > high.budget.lo);
  assert.equal(high.samples, entry.model.samples);
});

test('budget intervals use optional reserve uncertainty and over-capacity is explicit', () => {
  const state = createMetabolismState({ hysteresisSteps: 1 });
  const W = 100_000;
  const report = observeMetabolism(state, 'group-a', {
    contextWindow: W,
    usedTokens: 40_000,
    reserveInterval: [0.55, 0.65],
    teamLoad: 0.1,
    taskLoad: 0.2,
    errorRate: 0.01,
  });
  assert.deepEqual(report.reserveInterval, [0.55, 0.65]);
  assert.ok(Math.abs(report.budget.lo - Math.max(0, 0.55 - report.floor)) < 1e-12);
  assert.ok(Math.abs(report.budget.hi - Math.max(0, 0.65 - report.floor)) < 1e-12);
  assert.ok(report.budget.hi >= report.budget.lo);

  const over = observeMetabolism(state, 'group-b', {
    contextWindow: W,
    usedTokens: 120_000,
    teamLoad: 0.1,
    taskLoad: 0.2,
    errorRate: 0.01,
  });
  assert.equal(over.overCapacity, true);
  assert.equal(over.pressure, 1);
  assert.equal(over.reserve, 0);
  assert.equal(over.zone, 'red');
});

test('missing collaboration signals are reported and do not silently become learned facts', () => {
  const state = createMetabolismState();
  const report = observeMetabolism(state, 'group-missing', observation(100_000, 0.2));
  assert.deepEqual(report.missing, ['teamLoad', 'taskLoad', 'errorRate']);
  const line = formatMetabolismReport(report);
  assert.match(line, /^\[META\] group=group-missing n=0 W=100000 /);
  assert.match(line, /reserve=0\.800\[0\.800,0\.800\]/);
  assert.match(line, /hard=0\.\.1/);
  assert.match(line, /missing=teamLoad,taskLoad,errorRate/);
});

test('worsening zone is immediate and recovery needs consecutive confirmations', () => {
  const state = createMetabolismState({
    hysteresisSteps: 2,
    priorSd: 0.02,
    initialNoise: 0.0001,
  });
  const group = 'hysteresis-group';
  const W = 1_000_000;
  const base = { teamLoad: 0.2, taskLoad: 0.3, errorRate: 0.02 };
  const first = observeMetabolism(state, group, observation(W, 0.5, base));
  // Train a narrow, low-burn posterior while staying far from the floor.
  for (let index = 0; index < 70; index += 1) {
    observeMetabolism(state, group, observation(W, 0.5, { ...base, observedTokens: W * 0.03 }));
  }
  const trained = observeMetabolism(state, group, observation(W, 0.5, base));
  assert.ok(trained.zone === 'green' || trained.rawZone !== 'red');

  const squeezed = observeMetabolism(state, group, observation(W, 0.99, base));
  assert.equal(squeezed.rawZone, 'red');
  assert.equal(squeezed.zone, 'red');

  const recoveredOne = observeMetabolism(state, group, observation(W, 0.1, {
    ...base,
    observedTokens: W * 0.01,
  }));
  assert.equal(recoveredOne.rawZone, 'green');
  assert.notEqual(recoveredOne.zone, 'green');
  const recoveredTwo = observeMetabolism(state, group, observation(W, 0.1, base));
  assert.equal(recoveredTwo.rawZone, 'green');
  assert.equal(recoveredTwo.zone, 'green');
  assert.equal(first.samples, 0);
});

test('groups have independent posteriors and a window change resets only that group', () => {
  const state = createMetabolismState({ hysteresisSteps: 1, priorSd: 0.02, initialNoise: 0.0001 });
  const W = 1_000_000;
  const params = { teamLoad: 0.2, taskLoad: 0.3, errorRate: 0.02 };
  observeMetabolism(state, 'group-a', observation(W, 0.5, params));
  for (let index = 0; index < 50; index += 1) {
    observeMetabolism(state, 'group-a', observation(W, 0.5, { ...params, observedTokens: W * 0.04 }));
  }
  const bFirst = observeMetabolism(state, 'group-b', observation(W, 0.5, params));
  assert.equal(bFirst.samples, 0);
  assert.equal(state.groups.get('group-b').model.samples, 0);
  assert.ok(state.groups.get('group-a').model.samples >= 50);
  assert.ok(state.groups.get('group-a').model.beta.some((value) => Math.abs(value) > 1e-6));

  const reset = observeMetabolism(state, 'group-a', observation(500_000, 0.5, params));
  assert.equal(reset.reset, 'window-changed');
  assert.equal(reset.samples, 0);
  assert.equal(state.groups.get('group-a').model.samples, 0);
});

