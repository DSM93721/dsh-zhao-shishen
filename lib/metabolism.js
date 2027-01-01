// Pure online metabolic budget estimator for the Zhao Shishen toolkit.
//
// There is deliberately no configurable floor, token budget or percentage:
// every reported limit is a function of the current observation and the
// learned posterior. Configuration contains only estimator/control settings
// (confidence, forgetting, prior uncertainty, hysteresis, memory bound).
//
// This module performs no I/O, reads no DSH services and never calls a model.
// Callers supply normalized observations. The separate observe-only Host
// adapter in ./metabolism-host.js reads tokenMeter/tokenUsage and session
// signals and chooses the model/task/environment group.

export const METABOLISM_FEATURE_NAMES = Object.freeze([
  'intercept',
  'pressure',
  'previousBurn',
  'recentRate',
  'teamLoad',
  'taskLoad',
  'errorRate',
]);

export const METABOLISM_ZONES = Object.freeze(['green', 'yellow', 'red']);

// Estimator/control settings only. None of these is a resource quota.
export const DEFAULT_METABOLISM_CONFIG = Object.freeze({
  confidence: 0.9,
  forgetting: 0.97,
  processNoise: 0.000001,
  priorSd: 0.05,
  initialNoise: 0.001,
  noiseFloor: 0.0000000001,
  rateSmoothing: 0.5,
  hysteresisSteps: 2,
  maxGroups: 64,
});

const DIMENSION = METABOLISM_FEATURE_NAMES.length;
const MAX_HORIZON = 10_000;
const ZONE_SEVERITY = Object.freeze({ green: 0, yellow: 1, red: 2 });
const CONFIG_KEYS = new Set(Object.keys(DEFAULT_METABOLISM_CONFIG));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message) {
  throw new TypeError(`zhao-metabolism: ${message}`);
}

function finiteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${label} must be a finite number`);
  return value;
}

function unitNumber(value, label) {
  finiteNumber(value, label);
  if (value < 0 || value > 1) invalid(`${label} must be between 0 and 1`);
  return value;
}

function optionalUnit(value, label) {
  return value === undefined ? undefined : unitNumber(value, label);
}

export function normalizeMetabolismConfig(raw = {}) {
  if (!isObject(raw)) invalid('config must be an object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      invalid(`unknown config key "${key}"; budgets/floors are computed, not configured`);
    }
  }
  const confidence = raw.confidence === undefined ? DEFAULT_METABOLISM_CONFIG.confidence : raw.confidence;
  finiteNumber(confidence, 'confidence');
  if (confidence <= 0.5 || confidence >= 1) invalid('confidence must be greater than 0.5 and less than 1');

  const forgetting = raw.forgetting === undefined ? DEFAULT_METABOLISM_CONFIG.forgetting : raw.forgetting;
  finiteNumber(forgetting, 'forgetting');
  if (forgetting <= 0.5 || forgetting > 1) invalid('forgetting must be greater than 0.5 and at most 1');

  const processNoise = raw.processNoise === undefined ? DEFAULT_METABOLISM_CONFIG.processNoise : raw.processNoise;
  finiteNumber(processNoise, 'processNoise');
  if (processNoise < 0 || processNoise > 1) invalid('processNoise must be between 0 and 1');

  const priorSd = raw.priorSd === undefined ? DEFAULT_METABOLISM_CONFIG.priorSd : raw.priorSd;
  finiteNumber(priorSd, 'priorSd');
  if (priorSd <= 0 || priorSd > 10) invalid('priorSd must be greater than 0 and at most 10');

  const initialNoise = raw.initialNoise === undefined ? DEFAULT_METABOLISM_CONFIG.initialNoise : raw.initialNoise;
  finiteNumber(initialNoise, 'initialNoise');
  if (initialNoise <= 0 || initialNoise > 1) invalid('initialNoise must be greater than 0 and at most 1');

  const noiseFloor = raw.noiseFloor === undefined ? DEFAULT_METABOLISM_CONFIG.noiseFloor : raw.noiseFloor;
  finiteNumber(noiseFloor, 'noiseFloor');
  if (noiseFloor <= 0 || noiseFloor > 1) invalid('noiseFloor must be greater than 0 and at most 1');

  const rateSmoothing = raw.rateSmoothing === undefined ? DEFAULT_METABOLISM_CONFIG.rateSmoothing : raw.rateSmoothing;
  finiteNumber(rateSmoothing, 'rateSmoothing');
  if (rateSmoothing < 0 || rateSmoothing > 1) invalid('rateSmoothing must be between 0 and 1');

  const hysteresisSteps = raw.hysteresisSteps === undefined ? DEFAULT_METABOLISM_CONFIG.hysteresisSteps : raw.hysteresisSteps;
  if (!Number.isInteger(hysteresisSteps) || hysteresisSteps < 1 || hysteresisSteps > 20) {
    invalid('hysteresisSteps must be an integer from 1 to 20');
  }

  const maxGroups = raw.maxGroups === undefined ? DEFAULT_METABOLISM_CONFIG.maxGroups : raw.maxGroups;
  if (!Number.isInteger(maxGroups) || maxGroups < 1 || maxGroups > 512) {
    invalid('maxGroups must be an integer from 1 to 512');
  }

  return {
    confidence,
    forgetting,
    processNoise,
    priorSd,
    initialNoise,
    noiseFloor,
    rateSmoothing,
    hysteresisSteps,
    maxGroups,
  };
}

// Rational approximation (Abramowitz-Stegun 26.2.23). It is used only to set
// a quantile; it is deterministic and accurate enough for this estimator.
function inverseNormalCdf(probability) {
  if (!(probability > 0 && probability < 1)) invalid('interval probability must be inside (0,1)');
  if (probability === 0.5) return 0;
  if (probability < 0.5) return -inverseNormalCdf(1 - probability);
  const t = Math.sqrt(-2 * Math.log(1 - probability));
  return t - ((0.010328 * t + 0.802853) * t + 2.515517)
    / (((0.001308 * t + 0.189269) * t + 1.432788) * t + 1);
}

function dot(left, right) {
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += left[index] * right[index];
  return total;
}

function quadratic(features, matrix) {
  let total = 0;
  for (let row = 0; row < DIMENSION; row += 1) {
    for (let column = 0; column < DIMENSION; column += 1) {
      total += features[row] * matrix[row][column] * features[column];
    }
  }
  return total;
}

function matrixVector(matrix, vector) {
  return matrix.map((row) => dot(row, vector));
}

function identityCovariance(variance) {
  return Array.from({ length: DIMENSION }, (_, row) =>
    Array.from({ length: DIMENSION }, (_, column) => (row === column ? variance : 0)));
}

function modelFromConfig(config) {
  return {
    config,
    beta: new Array(DIMENSION).fill(0),
    covariance: identityCovariance(config.priorSd * config.priorSd),
    noise: config.initialNoise,
    samples: 0,
  };
}

export function createBurnModel(rawConfig = {}) {
  return modelFromConfig(normalizeMetabolismConfig(rawConfig));
}

function validateFeatures(features) {
  if (!Array.isArray(features) || features.length !== DIMENSION
    || !features.every((value) => typeof value === 'number' && Number.isFinite(value))) {
    invalid(`features must be an array of ${DIMENSION} finite numbers`);
  }
  return features;
}

export function buildMetabolismFeatures(input) {
  if (!isObject(input)) invalid('feature input must be an object');
  const pressure = unitNumber(input.pressure, 'pressure');
  const previousBurn = input.previousBurn === undefined
    ? 0
    : finiteNumber(input.previousBurn, 'previousBurn');
  const recentRate = input.recentRate === undefined
    ? 0
    : finiteNumber(input.recentRate, 'recentRate');
  if (previousBurn < 0) invalid('previousBurn must be nonnegative');
  if (recentRate < 0) invalid('recentRate must be nonnegative');
  const teamLoad = optionalUnit(input.teamLoad, 'teamLoad') ?? 0;
  const taskLoad = optionalUnit(input.taskLoad, 'taskLoad') ?? 0;
  const errorRate = optionalUnit(input.errorRate, 'errorRate') ?? 0;
  return [1, pressure, previousBurn, recentRate, teamLoad, taskLoad, errorRate];
}

function normalizeHorizon(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_HORIZON) {
    invalid(`horizon must be an integer from 1 to ${MAX_HORIZON}`);
  }
  return value;
}

export function predictBurn(model, features, options = {}) {
  if (!isObject(model) || !Array.isArray(model.beta) || model.beta.length !== DIMENSION
    || !Array.isArray(model.covariance) || model.covariance.length !== DIMENSION
    || !model.config) {
    invalid('invalid burn model');
  }
  validateFeatures(features);
  if (!isObject(options)) invalid('prediction options must be an object');
  const horizon = normalizeHorizon(options.horizon === undefined ? 1 : options.horizon);
  const confidence = options.confidence === undefined ? model.config.confidence : options.confidence;
  finiteNumber(confidence, 'confidence');
  if (confidence <= 0.5 || confidence >= 1) invalid('confidence must be greater than 0.5 and less than 1');

  const mean = dot(model.beta, features);
  const parameterVariance = Math.max(0, quadratic(features, model.covariance));
  const stepVariance = parameterVariance + model.noise;
  const stepSd = Math.sqrt(Math.max(0, stepVariance));
  const z = inverseNormalCdf(1 - (1 - confidence) / 2);
  const sumVariance = horizon * horizon * parameterVariance + horizon * model.noise;
  const sd = Math.sqrt(Math.max(0, sumVariance));
  return {
    mean: horizon * mean,
    sd,
    lo: Math.max(0, horizon * mean - z * sd),
    hi: Math.max(0, horizon * mean + z * sd),
    horizon,
    confidence,
    z,
    step: {
      mean,
      variance: stepVariance,
      sd: stepSd,
      lo: Math.max(0, mean - z * stepSd),
      hi: Math.max(0, mean + z * stepSd),
    },
  };
}

export function updateBurnModel(model, features, target) {
  if (!isObject(model) || !Array.isArray(model.beta) || model.beta.length !== DIMENSION
    || !Array.isArray(model.covariance) || model.covariance.length !== DIMENSION
    || !model.config) {
    invalid('invalid burn model');
  }
  validateFeatures(features);
  finiteNumber(target, 'observed burn');
  if (target < 0) invalid('observed burn must be nonnegative');

  const { config } = model;
  const residual = target - dot(model.beta, features);

  // Discard old evidence slowly, then allow the state to move (Kalman/RLS).
  for (let row = 0; row < DIMENSION; row += 1) {
    for (let column = 0; column < DIMENSION; column += 1) {
      model.covariance[row][column] /= config.forgetting;
    }
    model.covariance[row][row] += config.processNoise;
  }

  const Px = matrixVector(model.covariance, features);
  const denominator = model.noise + dot(features, Px);
  const gain = Px.map((value) => value / denominator);
  model.beta = model.beta.map((value, index) => value + gain[index] * residual);

  for (let row = 0; row < DIMENSION; row += 1) {
    for (let column = 0; column < DIMENSION; column += 1) {
      model.covariance[row][column] -= gain[row] * Px[column];
    }
  }
  for (let row = 0; row < DIMENSION; row += 1) {
    for (let column = row + 1; column < DIMENSION; column += 1) {
      const symmetric = (model.covariance[row][column] + model.covariance[column][row]) / 2;
      model.covariance[row][column] = symmetric;
      model.covariance[column][row] = symmetric;
    }
  }

  model.noise = Math.max(
    config.noiseFloor,
    config.forgetting * model.noise + (1 - config.forgetting) * residual * residual,
  );
  model.samples += 1;
  return { residual };
}

export function createMetabolismState(rawConfig = {}) {
  return {
    config: normalizeMetabolismConfig(rawConfig),
    groups: new Map(),
  };
}

function normalizeObservation(observation) {
  if (!isObject(observation)) invalid('observation must be an object');
  const contextWindow = finiteNumber(observation.contextWindow, 'contextWindow');
  if (contextWindow <= 0) invalid('contextWindow must be greater than 0');
  const usedTokens = finiteNumber(observation.usedTokens, 'usedTokens');
  if (usedTokens < 0) invalid('usedTokens must be nonnegative');
  const observedTokens = observation.observedTokens === undefined
    ? undefined
    : finiteNumber(observation.observedTokens, 'observedTokens');
  if (observedTokens !== undefined && observedTokens < 0) invalid('observedTokens must be nonnegative');
  const rawPressure = usedTokens / contextWindow;
  const overCapacity = rawPressure > 1;
  const pressure = Math.min(1, Math.max(0, rawPressure));
  const reserve = 1 - pressure;

  let reserveInterval;
  if (observation.reserveInterval === undefined) {
    reserveInterval = [reserve, reserve];
  } else {
    if (!Array.isArray(observation.reserveInterval) || observation.reserveInterval.length !== 2) {
      invalid('reserveInterval must be an array of two fractions');
    }
    const lo = unitNumber(observation.reserveInterval[0], 'reserveInterval[0]');
    const hi = unitNumber(observation.reserveInterval[1], 'reserveInterval[1]');
    if (lo > hi) invalid('reserveInterval must be ordered [lo, hi]');
    reserveInterval = [lo, hi];
  }

  const horizon = normalizeHorizon(observation.horizon === undefined ? 1 : observation.horizon);
  const missing = [];
  const optionalSignal = (name) => {
    const value = observation[name];
    if (value === undefined) {
      missing.push(name);
      return 0;
    }
    return unitNumber(value, name);
  };
  const teamLoad = optionalSignal('teamLoad');
  const taskLoad = optionalSignal('taskLoad');
  const errorRate = optionalSignal('errorRate');

  return {
    contextWindow,
    usedTokens,
    observedTokens,
    pressure,
    overCapacity,
    reserve,
    reserveInterval,
    horizon,
    teamLoad,
    taskLoad,
    errorRate,
    missing,
  };
}

function newGroupEntry(key, config) {
  return {
    key,
    model: modelFromConfig(config),
    initialized: false,
    contextWindow: undefined,
    lastFeatures: undefined,
    previousBurn: 0,
    recentRate: 0,
    observations: 0,
    zone: undefined,
    pendingZone: undefined,
    pendingCount: 0,
  };
}

function zoneAfterHysteresis(entry, rawZone, hysteresisSteps) {
  if (entry.zone === undefined) {
    entry.zone = rawZone;
    entry.pendingZone = undefined;
    entry.pendingCount = 0;
    return entry.zone;
  }
  if (rawZone === entry.zone) {
    entry.pendingZone = undefined;
    entry.pendingCount = 0;
    return entry.zone;
  }
  // Worsening is immediate; improving needs consecutive confirmations.
  if (ZONE_SEVERITY[rawZone] > ZONE_SEVERITY[entry.zone]) {
    entry.zone = rawZone;
    entry.pendingZone = undefined;
    entry.pendingCount = 0;
    return entry.zone;
  }
  if (entry.pendingZone === rawZone) entry.pendingCount += 1;
  else {
    entry.pendingZone = rawZone;
    entry.pendingCount = 1;
  }
  if (entry.pendingCount >= hysteresisSteps) {
    entry.zone = rawZone;
    entry.pendingZone = undefined;
    entry.pendingCount = 0;
  }
  return entry.zone;
}

function rawZoneFor(reserveInterval, floor, stepBurnInterval, budget) {
  // The floor is the reserve to retain after the next step. If current reserve
  // is already below it, no positive next-step budget can restore it.
  if (reserveInterval[0] < floor) return 'red';
  if (stepBurnInterval.hi <= budget[0]) return 'green';
  if (stepBurnInterval.lo > budget[1]) return 'red';
  return 'yellow';
}

export function observeMetabolism(state, groupKey, observation) {
  if (!isObject(state) || !(state.groups instanceof Map) || !isObject(state.config)) {
    invalid('invalid metabolism state');
  }
  if (typeof groupKey !== 'string' || groupKey.trim().length === 0) {
    invalid('group must be a non-empty string');
  }
  const key = groupKey.trim();
  const normalized = normalizeObservation(observation);

  let entry = state.groups.get(key);
  let reset = null;
  if (entry && entry.contextWindow !== undefined && entry.contextWindow !== normalized.contextWindow) {
    // A window change is a different resource environment. Never mix its
    // normalized burn with the old window's posterior.
    state.groups.delete(key);
    entry = undefined;
    reset = 'window-changed';
  }
  if (!entry) {
    if (state.groups.size >= state.config.maxGroups) {
      const oldest = state.groups.keys().next().value;
      if (oldest !== undefined) state.groups.delete(oldest);
    }
    entry = newGroupEntry(key, state.config);
    state.groups.set(key, entry);
  }

  let observedBurn = null;
  if (!entry.initialized) {
    if (normalized.observedTokens !== undefined) {
      const seeded = normalized.observedTokens / normalized.contextWindow;
      entry.previousBurn = seeded;
      entry.recentRate = seeded;
      observedBurn = seeded;
    }
  } else if (normalized.observedTokens !== undefined) {
    const burn = normalized.observedTokens / normalized.contextWindow;
    updateBurnModel(entry.model, entry.lastFeatures, burn);
    entry.recentRate = state.config.rateSmoothing * burn
      + (1 - state.config.rateSmoothing) * entry.recentRate;
    entry.previousBurn = burn;
    observedBurn = burn;
  }

  const features = buildMetabolismFeatures({
    pressure: normalized.pressure,
    previousBurn: entry.previousBurn,
    recentRate: entry.recentRate,
    teamLoad: normalized.teamLoad,
    taskLoad: normalized.taskLoad,
    errorRate: normalized.errorRate,
  });
  const stepBurn = predictBurn(entry.model, features, { horizon: 1 });
  // `horizon` counts the future steps whose load must remain covered after
  // the next step. The implementation approximates those steps by holding the
  // current features constant; it is a one-step controller with a dynamic
  // look-ahead reserve, not a full multi-step task forecast.
  const horizonForecast = predictBurn(entry.model, features, { horizon: normalized.horizon });
  const floor = horizonForecast.hi;
  const budget = [
    Math.max(0, normalized.reserveInterval[0] - floor),
    Math.max(0, normalized.reserveInterval[1] - floor),
  ];
  const rawZone = rawZoneFor(
    normalized.reserveInterval,
    floor,
    { lo: stepBurn.step.lo, hi: stepBurn.step.hi },
    budget,
  );
  const zone = zoneAfterHysteresis(entry, rawZone, state.config.hysteresisSteps);

  entry.lastFeatures = features;
  entry.contextWindow = normalized.contextWindow;
  entry.initialized = true;
  entry.observations += 1;

  return {
    group: key,
    samples: entry.model.samples,
    observations: entry.observations,
    contextWindow: normalized.contextWindow,
    usedTokens: normalized.usedTokens,
    pressure: normalized.pressure,
    overCapacity: normalized.overCapacity,
    reserve: normalized.reserve,
    reserveInterval: [...normalized.reserveInterval],
    horizon: normalized.horizon,
    burn: {
      mean: stepBurn.step.mean,
      sd: stepBurn.step.sd,
      lo: stepBurn.step.lo,
      hi: stepBurn.step.hi,
    },
    floor,
    budget: { lo: budget[0], hi: budget[1] },
    zone,
    rawZone,
    observedBurn,
    missing: [...normalized.missing],
    reset,
    hard: { reserve: [0, 1] },
  };
}

function decimal(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(3);
}

function compactGroup(value) {
  return String(value).replace(/[^\w./:@+-]+/g, '_').slice(0, 80);
}

export function formatMetabolismReport(report) {
  if (!isObject(report)) invalid('report must be an object');
  const parts = [
    '[META]',
    `group=${compactGroup(report.group)}`,
    `n=${report.samples}`,
    `W=${report.contextWindow}`,
    `reserve=${decimal(report.reserve)}[${decimal(report.reserveInterval[0])},${decimal(report.reserveInterval[1])}]`,
    `floor=${decimal(report.floor)}`,
    `budget=[${decimal(report.budget.lo)},${decimal(report.budget.hi)}]`,
    `burn=[${decimal(report.burn.lo)},${decimal(report.burn.hi)}]`,
    `h=${report.horizon}`,
    `zone=${report.zone}`,
    'hard=0..1',
  ];
  if (report.overCapacity) parts.push('over=1');
  if (report.missing?.length) parts.push(`missing=${report.missing.join(',')}`);
  return parts.join(' ');
}
