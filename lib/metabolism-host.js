// Host-level observe-only metabolism context for the Zhao mode's tool plugin.
// It reads DSH token pressure/usage plus optional session signals, feeds the
// pure estimator, and injects a compact [META] line before model requests.
// There is no actuator, no fixed quota, no disk I/O, and no cross-session or
// cross-reload state: a reload starts a fresh online learning episode.

import {
  createMetabolismState,
  formatMetabolismReport,
  observeMetabolism,
} from './metabolism.js';
import { currentPreset, presetMatches, presetResolver } from './preset.js';
import { isTelemetryIgnoredError } from './error-class.js';

export const name = 'zhao-metabolism';
export const inject = ['systemPrompt', 'agents'];

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function attempt(fn) {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeCall(fn) {
  return attempt(fn).value;
}

function clampUnit(value) {
  return Math.max(0, Math.min(1, value));
}

export function normalizeConfig(raw = {}) {
  if (!isObject(raw)) throw new TypeError('zhao-metabolism: config must be an object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new TypeError(`zhao-metabolism: unknown config key "${key}"; floor/budget/quota keys are computed, not configured`);
    }
  }
  const enabled = raw.enabled === undefined ? DEFAULT_CONFIG.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-metabolism: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao-metabolism: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = raw.includeSubagents === undefined ? DEFAULT_CONFIG.includeSubagents : raw.includeSubagents;
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao-metabolism: includeSubagents must be boolean or "perception"');
  }
  return {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
  };
}

function isSubagent(session) {
  const header = session?.header || {};
  return header.origin === 'subagent' || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
}

function matchesPreset(session, presets, resolvePreset) {
  return presetMatches(session, presets, resolvePreset);
}

export function createHostState() {
  return {
    metabolism: createMetabolismState(),
    revision: 0,
    current: { toolCalls: 0, toolErrors: 0 },
    lastTurn: undefined,
    lastSignature: undefined,
    lastText: '',
    lastUsageGroup: undefined,
    lastUsageTotal: undefined,
  };
}

// Lightweight feedback reducer: only counts needed for errorRate and revision.
// Observation failures are contained; they must not break session event delivery.
export function reduceHostEvent(state, event) {
  if (!state || !event || typeof event.type !== 'string') return state;
  try {
    switch (event.type) {
      case 'turn/start':
        state.current = { toolCalls: 0, toolErrors: 0 };
        state.revision += 1;
        break;
      case 'tool/call':
        state.current.toolCalls += 1;
        state.revision += 1;
        break;
      case 'tool/result': {
        const message = event.data?.message;
        if ((event.data?.error || message?.isError) && !isTelemetryIgnoredError(event.data)) {
          state.current.toolErrors += 1;
        }
        state.revision += 1;
        break;
      }
      case 'turn/end':
        state.lastTurn = {
          toolCalls: state.current.toolCalls,
          toolErrors: state.current.toolErrors,
        };
        state.current = { toolCalls: 0, toolErrors: 0 };
        state.revision += 1;
        break;
      case 'assistant/message':
        state.revision += 1;
        break;
      default:
        break;
    }
  } catch {
    // Feedback observation must stay fail-open.
  }
  return state;
}

function errorRateOf(state) {
  const sample = state.current.toolCalls > 0 ? state.current : state.lastTurn;
  if (!sample || !Number.isFinite(sample.toolCalls) || sample.toolCalls <= 0) return undefined;
  return clampUnit(sample.toolErrors / sample.toolCalls);
}

function teamLoadOf(ctx, agent) {
  if (!agent) return undefined;
  const capacity = safeCall(() => ctx.get?.('subagents')?.capacityOf?.(agent));
  if (!capacity || !Number.isFinite(capacity.running) || !Number.isFinite(capacity.limit) || capacity.limit <= 0) {
    return undefined;
  }
  return clampUnit(capacity.running / capacity.limit);
}

// A best-effort, bounded proxy for open work: active background jobs, open
// team tasks, an active plan and an active/blocked goal. Readable components
// contribute; an unavailable component contributes zero, and taskLoad is
// reported as missing only when no component is readable.
// `open / (open + 2)` is a monotone load scale, not a resource quota.
function taskLoadOf(ctx, session, agent) {
  if (!agent) return undefined;
  let readable = 0;
  let jobsOpen = 0;
  let teamOpen = 0;
  let planOpen = 0;
  let goalOpen = 0;

  const jobsService = safeCall(() => ctx.get?.('jobs'));
  if (jobsService && typeof jobsService.list === 'function') {
    const jobs = attempt(() => jobsService.list(session.id));
    if (jobs.ok && Array.isArray(jobs.value)) {
      jobsOpen = jobs.value.filter((job) => job.status === 'running' || job.status === 'stopping').length;
      readable += 1;
    }
  }

  const teamService = safeCall(() => ctx.get?.('agentTeams'));
  if (teamService) {
    const teamEnabled = typeof teamService.isEnabled === 'function'
      ? attempt(() => teamService.isEnabled(agent))
      : { ok: true, value: true };
    if (teamEnabled.ok) {
      if (teamEnabled.value === false) {
        readable += 1;
      } else if (typeof teamService.listTasks === 'function') {
        const tasks = attempt(() => teamService.listTasks(agent));
        if (tasks.ok && Array.isArray(tasks.value)) {
          teamOpen = tasks.value.filter((task) => task.status === 'pending' || task.status === 'in_progress').length;
          readable += 1;
        }
      }
    }
  }

  const planService = safeCall(() => ctx.get?.('planMode'));
  const goalService = safeCall(() => ctx.get?.('goals'));
  if (planService && typeof planService.get === 'function') {
    const plan = attempt(() => planService.get(agent));
    if (plan.ok) {
      planOpen = plan.value?.active === true ? 1 : 0;
      readable += 1;
    }
  }
  if (goalService && typeof goalService.get === 'function') {
    const goal = attempt(() => goalService.get(agent));
    if (goal.ok) {
      goalOpen = goal.value && (goal.value.phase === 'active' || goal.value.phase === 'blocked') ? 1 : 0;
      readable += 1;
    }
  }
  if (readable === 0) return undefined;
  const open = jobsOpen + teamOpen + planOpen + goalOpen;
  return clampUnit(open / (open + 2));
}

function usageTotalOf(usage) {
  if (!usage || !Number.isFinite(usage.uncachedInputTokens)) return undefined;
  const input = usage.uncachedInputTokens
    + (Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0)
    + (Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0);
  const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  const total = input + output;
  return Number.isFinite(total) && total >= 0 ? total : undefined;
}

function readPressure(ctx, session) {
  return safeCall(() => ctx.get?.('tokenMeter')?.contextPressure?.(session)) || {};
}

function readUsage(ctx, session) {
  return safeCall(() => ctx.get?.('sessionProjections')?.getProjections?.(session, ['tokenUsage'])?.values?.tokenUsage);
}

function readRoute(session) {
  return safeCall(() => (typeof session?.requestContext === 'function' ? session.requestContext() : undefined));
}

// Exported for focused adapter tests and inspection. Returns undefined when
// the minimum pressure/window pair is not yet available.
export function collectHostObservation(ctx, session, state) {
  if (!ctx || !session || !state) return undefined;
  const pressure = readPressure(ctx, session);
  const contextWindow = Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0
    ? pressure.contextWindow
    : undefined;
  const usedTokens = Number.isFinite(pressure.projectedTokens)
    ? pressure.projectedTokens
    : Number.isFinite(pressure.pressureTokens) ? pressure.pressureTokens : undefined;
  if (contextWindow === undefined || usedTokens === undefined) return undefined;

  const route = readRoute(session);
  const provider = typeof route?.provider === 'string' && route.provider ? route.provider : 'unknown';
  const model = typeof route?.model === 'string' && route.model ? route.model : 'unknown';
  const preset = currentPreset(ctx, session) || 'unknown';
  const groupKey = `${provider}/${model}/${preset}/${contextWindow}`;
  const agent = safeCall(() => ctx.agents?.get?.(session.id));
  const teamLoad = teamLoadOf(ctx, agent);
  const taskLoad = taskLoadOf(ctx, session, agent);
  const errorRate = errorRateOf(state);
  const observation = { contextWindow, usedTokens, horizon: 1 };
  if (teamLoad !== undefined) observation.teamLoad = teamLoad;
  if (taskLoad !== undefined) observation.taskLoad = taskLoad;
  if (errorRate !== undefined) observation.errorRate = errorRate;
  return {
    groupKey,
    observation,
    usageTotal: usageTotalOf(readUsage(ctx, session)),
  };
}

export function formatHostReport(report) {
  const line = formatMetabolismReport(report);
  const rest = line.startsWith('[META] ') ? line.slice(7) : line;
  return `[META] observe-only; no-quota; budget=next-step range; ${rest}`;
}

// One observation per changed (group, pressure, usage, event-revision)
// signature. Duplicate assemblies at the same point return the cached line and
// do not advance the estimator or hysteresis twice.
export function buildMetabolismContext(ctx, session, state) {
  try {
    const collected = collectHostObservation(ctx, session, state);
    if (!collected) return '';
    const { groupKey, observation, usageTotal } = collected;
    const signature = `${groupKey}|${observation.usedTokens}|${usageTotal ?? ''}|${state.revision}`;
    if (state.lastSignature === signature) return state.lastText;

    let observedTokens;
    let nextUsageGroup = state.lastUsageGroup;
    let nextUsageTotal = state.lastUsageTotal;
    if (usageTotal !== undefined) {
      if (state.lastUsageGroup === groupKey
        && Number.isFinite(state.lastUsageTotal)
        && usageTotal >= state.lastUsageTotal) {
        const delta = usageTotal - state.lastUsageTotal;
        if (delta > 0) observedTokens = delta;
      }
      nextUsageGroup = groupKey;
      nextUsageTotal = usageTotal;
    } else {
      nextUsageGroup = groupKey;
      nextUsageTotal = undefined;
    }

    const report = observeMetabolism(state.metabolism, groupKey, {
      ...observation,
      ...(observedTokens !== undefined ? { observedTokens } : {}),
    });
    state.lastUsageGroup = nextUsageGroup;
    state.lastUsageTotal = nextUsageTotal;
    state.lastSignature = signature;
    state.lastText = formatHostReport(report);
    return state.lastText;
  } catch {
    return '';
  }
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config);
  if (!settings.enabled) return () => {};
  if (!ctx?.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ZHAO_METABOLISM_NO_SYSTEM_PROMPT: zhao-metabolism requires ctx.systemPrompt.context');
  }
  const states = new WeakMap();
  const stateFor = (session) => {
    if (!session || typeof session !== 'object') return undefined;
    let state = states.get(session);
    if (!state) {
      state = createHostState();
      states.set(session, state);
    }
    return state;
  };
  let offEvent;
  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', (session, event) => {
      try {
        reduceHostEvent(stateFor(session), event);
      } catch {
        // Keep observation failure contained outside the session feed.
      }
    });
    if (typeof off === 'function') offEvent = off;
  }
  const dispose = ctx.systemPrompt.context({
    name: 'zhao:metabolism',
    order: 240,
    // Required for the same reason as ENV/WORK: this is a preset organ.
    required: true,
    interpolate: false,
    text: ({ session }) => {
      if (!session) return '';
      if (!matchesPreset(session, settings.presets, presetResolver(ctx))) return '';
      if (settings.includeSubagents === false && isSubagent(session)) return '';
      return buildMetabolismContext(ctx, session, stateFor(session));
    },
  });
  return () => {
    if (typeof dispose === 'function') dispose();
    if (typeof offEvent === 'function') offEvent();
  };
}
