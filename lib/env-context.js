// Host-level automatic environment snapshot for the Zhao mode's tool plugin.
// It is a context provider, not a tool: DSH assembles it before each model
// request and emits a durable `runtime-context` snapshot only when it changes.
// Broad sensors are optional and event-driven; steady-state output stays short.

import os from 'node:os';
import { createNetMonitor, formatNetLine, latestNetSample } from './net-probe.js';
import { currentPreset, presetMatches, presetResolver } from './preset.js';
import { isTelemetryIgnoredError } from './error-class.js';
import {
  WEB_MEMO_MAX,
  WEB_MEMO_TTL_MS,
  classifyWebOutcome,
  noteWebMemo,
  pruneWebMemo,
} from './web-memo.js';
import { readScarSense } from './scar-sense.js';

export { classifyWebOutcome };

export const name = 'zhao-env-context';
export const inject = ['systemPrompt', 'agents'];

export const SENSOR_IDS = Object.freeze([
  'goal',
  'plan',
  'jobs',
  'team',
  'subagents',
  'workspace',
  'feedback',
]);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
  pressureBand: 10,
  usageBand: 10000,
  maxChars: 480,
  optionalBudget: 220,
  hardware: true,
  network: true,
  networkHost: 'api.deepseek.com',
  networkPort: 443,
  networkSamples: 3,
  networkTimeoutMs: 800,
  networkGapMs: 120,
  networkRefreshMs: 60000,
  sensors: SENSOR_IDS,
  workspaceFiles: 2,
  workspaceListThreshold: 5,
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function clip(value, max) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function safeCall(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export function normalizeConfig(raw = {}) {
  if (!isObject(raw)) throw new TypeError('zhao-env-context: config must be an object');
  const enabled = raw.enabled === undefined ? DEFAULT_CONFIG.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-env-context: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao-env-context: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = raw.includeSubagents === undefined ? DEFAULT_CONFIG.includeSubagents : raw.includeSubagents;
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao-env-context: includeSubagents must be boolean or "perception"');
  }
  const pressureBand = raw.pressureBand === undefined ? DEFAULT_CONFIG.pressureBand : raw.pressureBand;
  if (!isPositiveInteger(pressureBand) || pressureBand > 100) {
    throw new TypeError('zhao-env-context: pressureBand must be an integer from 1 to 100');
  }
  const usageBand = raw.usageBand === undefined ? DEFAULT_CONFIG.usageBand : raw.usageBand;
  if (!isPositiveInteger(usageBand)) throw new TypeError('zhao-env-context: usageBand must be a positive integer');
  const maxChars = raw.maxChars === undefined ? DEFAULT_CONFIG.maxChars : raw.maxChars;
  if (!isPositiveInteger(maxChars) || maxChars < 200 || maxChars > 4000) {
    throw new TypeError('zhao-env-context: maxChars must be an integer from 200 to 4000');
  }
  const optionalBudget = raw.optionalBudget === undefined ? DEFAULT_CONFIG.optionalBudget : raw.optionalBudget;
  if (!Number.isInteger(optionalBudget) || optionalBudget < 0 || optionalBudget > 2000) {
    throw new TypeError('zhao-env-context: optionalBudget must be an integer from 0 to 2000');
  }
  const hardware = raw.hardware === undefined ? DEFAULT_CONFIG.hardware : raw.hardware;
  if (typeof hardware !== 'boolean') throw new TypeError('zhao-env-context: hardware must be boolean');
  const network = raw.network === undefined ? DEFAULT_CONFIG.network : raw.network;
  if (typeof network !== 'boolean') throw new TypeError('zhao-env-context: network must be boolean');
  const networkHost = raw.networkHost === undefined ? DEFAULT_CONFIG.networkHost : raw.networkHost;
  if (typeof networkHost !== 'string' || networkHost.trim().length === 0 || networkHost.length > 253
    || /[\s/?#@]/.test(networkHost)) {
    throw new TypeError('zhao-env-context: networkHost must be a bare hostname or IP');
  }
  const networkPort = raw.networkPort === undefined ? DEFAULT_CONFIG.networkPort : raw.networkPort;
  if (!Number.isInteger(networkPort) || networkPort < 1 || networkPort > 65535) {
    throw new TypeError('zhao-env-context: networkPort must be an integer from 1 to 65535');
  }
  const networkSamples = raw.networkSamples === undefined ? DEFAULT_CONFIG.networkSamples : raw.networkSamples;
  if (!Number.isInteger(networkSamples) || networkSamples < 1 || networkSamples > 8) {
    throw new TypeError('zhao-env-context: networkSamples must be an integer from 1 to 8');
  }
  const networkTimeoutMs = raw.networkTimeoutMs === undefined ? DEFAULT_CONFIG.networkTimeoutMs : raw.networkTimeoutMs;
  if (!Number.isInteger(networkTimeoutMs) || networkTimeoutMs < 100 || networkTimeoutMs > 5000) {
    throw new TypeError('zhao-env-context: networkTimeoutMs must be an integer from 100 to 5000');
  }
  const networkGapMs = raw.networkGapMs === undefined ? DEFAULT_CONFIG.networkGapMs : raw.networkGapMs;
  if (!Number.isInteger(networkGapMs) || networkGapMs < 0 || networkGapMs > 1000) {
    throw new TypeError('zhao-env-context: networkGapMs must be an integer from 0 to 1000');
  }
  const networkRefreshMs = raw.networkRefreshMs === undefined ? DEFAULT_CONFIG.networkRefreshMs : raw.networkRefreshMs;
  if (!Number.isInteger(networkRefreshMs) || networkRefreshMs < 5000 || networkRefreshMs > 600000) {
    throw new TypeError('zhao-env-context: networkRefreshMs must be an integer from 5000 to 600000');
  }
  const sensors = raw.sensors === undefined ? [...DEFAULT_CONFIG.sensors] : raw.sensors;
  if (!Array.isArray(sensors) || !sensors.every((sensor) => typeof sensor === 'string' && SENSOR_IDS.includes(sensor))) {
    throw new TypeError(`zhao-env-context: sensors must be an array drawn from ${SENSOR_IDS.join(', ')}`);
  }
  const workspaceFiles = raw.workspaceFiles === undefined ? DEFAULT_CONFIG.workspaceFiles : raw.workspaceFiles;
  if (!Number.isInteger(workspaceFiles) || workspaceFiles < 0 || workspaceFiles > 5) {
    throw new TypeError('zhao-env-context: workspaceFiles must be an integer from 0 to 5');
  }
  const workspaceListThreshold = raw.workspaceListThreshold === undefined
    ? DEFAULT_CONFIG.workspaceListThreshold
    : raw.workspaceListThreshold;
  if (!Number.isInteger(workspaceListThreshold) || workspaceListThreshold < 0 || workspaceListThreshold > 50) {
    throw new TypeError('zhao-env-context: workspaceListThreshold must be an integer from 0 to 50');
  }
  return {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
    pressureBand,
    usageBand,
    maxChars,
    optionalBudget,
    hardware,
    network,
    networkHost: networkHost.trim(),
    networkPort,
    networkSamples,
    networkTimeoutMs,
    networkGapMs,
    networkRefreshMs,
    sensors: [...new Set(sensors)],
    workspaceFiles,
    workspaceListThreshold,
  };
}

function compactNumber(value) {
  if (!Number.isFinite(value)) return '?';
  const abs = Math.abs(value);
  if (abs >= 1000000) {
    const text = (value / 1000000).toFixed(1).replace(/\.0$/, '');
    return `${text}M`;
  }
  if (abs >= 1000) {
    const text = (value / 1000).toFixed(1).replace(/\.0$/, '');
    return `${text}k`;
  }
  return String(Math.round(value));
}

function bandValue(value, band) {
  const lower = Math.floor(value / band) * band;
  if (lower >= 1000000) {
    return `${(lower / 1000000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (lower >= 1000) {
    return `${(lower / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(lower);
}

function usageBandFor(value, configured) {
  const magnitudeBand = 10 ** Math.max(3, Math.floor(Math.log10(Math.max(1, value))) - 1);
  return Math.max(configured, magnitudeBand);
}

// Coarse hardware capacity hint, read once from Node's os module and cached
// for the process lifetime. Only logical CPU threads and total RAM (rounded
// to 0.1 GiB) leave this module; CPU model, hostname, OS, load and free
// memory are deliberately not exported. "hardware: false" omits the field.
export function detectHardware() {
  try {
    const threads = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const totalBytes = os.totalmem();
    if (!Number.isFinite(threads) || threads < 1 || !Number.isFinite(totalBytes) || totalBytes <= 0) return {};
    return { threads: Math.round(threads), ramGiB: Math.round((totalBytes / 1073741824) * 10) / 10 };
  } catch {
    return {};
  }
}

const HARDWARE = detectHardware();

export function formatHardware(info = HARDWARE) {
  const parts = [];
  if (Number.isFinite(info?.threads) && info.threads > 0) parts.push(`cpu${Math.round(info.threads)}t`);
  const ram = info?.ramGiB;
  if (Number.isFinite(ram) && ram > 0) {
    const text = ram >= 100 ? String(Math.round(ram)) : String(Math.round(ram * 10) / 10);
    parts.push(`ram${text}G`);
  }
  return parts.join('/');
}

function isSubagent(session) {
  const header = session?.header || {};
  return header.origin === 'subagent' || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
}

function matchesPreset(session, presets, resolvePreset) {
  return presetMatches(session, presets, resolvePreset);
}

function safePressure(ctx, session) {
  try {
    const meter = ctx.get?.('tokenMeter');
    return meter?.contextPressure?.(session) || {};
  } catch {
    return {};
  }
}

function safeUsage(ctx, session) {
  try {
    const projections = ctx.get?.('sessionProjections');
    return projections?.getProjections?.(session, ['tokenUsage'])?.values?.tokenUsage;
  } catch {
    return undefined;
  }
}

function safeTurn(ctx, session) {
  try {
    return ctx.agents?.turnBoundaryOf?.(session)?.lastTurn;
  } catch {
    return undefined;
  }
}

function safeRoute(session) {
  try {
    return typeof session?.requestContext === 'function' ? session.requestContext() : undefined;
  } catch {
    return undefined;
  }
}

function safeAgent(ctx, session) {
  return safeCall(() => ctx.agents?.get?.(session?.id));
}

function reasonKind(reason) {
  if (typeof reason === 'string') return reason;
  if (reason && typeof reason.kind === 'string') return reason.kind;
  return undefined;
}

export function createFeedbackState() {
  return {
    workspaceSeq: undefined,
    workspaceSeeded: false,
    current: { toolCalls: 0, toolErrors: 0, lastErrorTool: undefined },
    callNames: new Map(),
    callHosts: new Map(),
    webHosts: new Map(),
    lastTurn: undefined,
  };
}

const WEB_MEMO_LINE_MAX = 120;

function fetchHostFromArguments(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const value = parsed && typeof parsed === 'object' ? parsed.url : undefined;
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !/^[a-z0-9.-]+$/.test(host)) return undefined;
    return clip(host, 32);
  } catch {
    return undefined;
  }
}

function noteWebOutcome(state, host, outcome) {
  if (!host) return;
  noteWebMemo(state.webHosts, host, outcome, { ttlMs: WEB_MEMO_TTL_MS, max: WEB_MEMO_MAX });
}

export function reduceSessionEvent(state, event) {
  if (!state || !event || typeof event.type !== 'string') return state;
  try {
    switch (event.type) {
      case 'turn/start':
        state.current = { toolCalls: 0, toolErrors: 0, lastErrorTool: undefined };
        state.callNames.clear();
        state.callHosts.clear();
        break;
      case 'tool/call': {
        state.current.toolCalls += 1;
        const callId = event.data?.callId;
        const toolName = event.data?.name;
        if (callId !== undefined && toolName !== undefined) {
          state.callNames.set(String(callId), clip(toolName, 32));
          if (toolName === 'web_fetch') {
            const host = fetchHostFromArguments(event.data?.arguments);
            if (host) state.callHosts.set(String(callId), host);
          }
        }
        break;
      }
      case 'tool/result': {
        const data = event.data;
        const message = data?.message;
        const callId = message?.toolCallId ?? data?.callId;
        const toolName = callId === undefined ? undefined : state.callNames.get(String(callId));
        const failed = Boolean(data?.error || message?.isError);
        const control = failed && isTelemetryIgnoredError(data);
        if (failed && !control) {
          state.current.toolErrors += 1;
          if (toolName) state.current.lastErrorTool = toolName;
        }
        if (toolName === 'web_fetch' && callId !== undefined && !control) {
          const host = state.callHosts.get(String(callId));
          if (host) noteWebOutcome(state, host, classifyWebOutcome(data));
        }
        if (callId !== undefined) state.callHosts.delete(String(callId));
        if (callId !== undefined) state.callNames.delete(String(callId));
        break;
      }
      case 'workspace/changes':
        state.workspaceSeq = event.seq;
        state.workspaceSeeded = true;
        break;
      case 'turn/end': {
        const reason = reasonKind(event.data?.reason);
        state.lastTurn = {
          turn: event.data?.turn,
          toolCalls: state.current.toolCalls,
          toolErrors: state.current.toolErrors,
          lastErrorTool: state.current.lastErrorTool,
          reason,
        };
        state.current = { toolCalls: 0, toolErrors: 0, lastErrorTool: undefined };
        state.callNames.clear();
        state.callHosts.clear();
        break;
      }
      default:
        break;
    }
  } catch {
    // Environment feedback must never break session event delivery.
  }
  return state;
}

function renderWebLine(state) {
  if (!state || !(state.webHosts instanceof Map) || state.webHosts.size === 0) return '';
  const now = Date.now();
  pruneWebMemo(state.webHosts, now, WEB_MEMO_TTL_MS);
  const entries = [...state.webHosts.entries()];
  if (entries.length === 0) return '';
  // Keep the most recent items first when the fixed-width line truncates.
  entries.reverse();
  const parts = [];
  let used = 4;
  for (const [host, entry] of entries) {
    const part = `${clip(host, 28)}:${entry.cls}${entry.count > 1 ? `x${entry.count}` : ''}`;
    if (used + part.length + 1 > WEB_MEMO_LINE_MAX) break;
    parts.push(part);
    used += part.length + 1;
  }
  return parts.length > 0 ? `web=${parts.join(',')}` : '';
}

const MAX_SCAR_LINE = 96;

function scarToolName(tool, max) {
  const safe = String(tool || '?').replace(/[^A-Za-z0-9_.:-]/g, '_');
  return safe.length <= max ? safe : `${safe.slice(0, Math.max(0, max - 1))}…`;
}

function renderScarToken(entry, toolMax) {
  const tool = scarToolName(entry.tool, toolMax);
  if (entry.blocked === true) {
    const raw = Number.isFinite(entry.blockedForSec) ? Math.round(entry.blockedForSec) : 1;
    const seconds = Math.min(86_400, Math.max(1, raw));
    return `blocked:${tool}(${seconds}s)`;
  }
  return `struck:${tool}`;
}

// Very small read-only hint derived from the immune module's session memory:
// it appears only after identical-parameter failures reached the strike
// threshold, and disappears when the scar is cleared, forgiven or expired.
// It never blocks, forgives, or repeats the failure text/arguments.
function renderScarLine(summary, config) {
  if (!config.sensors.includes('feedback')) return '';
  if (!summary || !Number.isInteger(summary.count) || summary.count <= 0 || !Array.isArray(summary.entries)) return '';
  const entries = summary.entries
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.tool === 'string' && entry.tool)
    .slice(0, summary.count);
  if (entries.length === 0) return '';
  if (summary.count === 1 && entries.length === 1) {
    const line = `scar=${renderScarToken(entries[0], 24)}`;
    return line.length <= MAX_SCAR_LINE ? line : '';
  }
  for (const toolMax of [20, 14, 10, 8]) {
    for (const limit of [2, 1]) {
      const shown = entries.slice(0, limit).map((entry) => renderScarToken(entry, toolMax));
      const rest = summary.count - shown.length;
      if (rest < 0) continue;
      const line = `scar=${summary.count}[${shown.join(',')}${rest > 0 ? `,+${rest}` : ''}]`;
      if (line.length <= MAX_SCAR_LINE) return line;
    }
  }
  return '';
}

const MAX_LOOP_LINE = 72;

// Read-only cross-signature stall cue derived from the immune module's tiny
// in-memory behavior summary: { state:'stall', failures, distinct, spanMs }.
// Only three bounded integers reach the card. No tool names, keys, arguments,
// error text or paths exist in the summary; malformed input is ignored.
function renderLoopLine(summary, config) {
  if (!config.sensors.includes('feedback')) return '';
  const loop = summary && typeof summary === 'object' ? summary.loop : undefined;
  if (!loop || typeof loop !== 'object' || loop.state !== 'stall') return '';
  const { failures, distinct, spanMs } = loop;
  if (!Number.isInteger(failures) || failures < 1 || failures > 999) return '';
  if (!Number.isInteger(distinct) || distinct < 1 || distinct > failures) return '';
  if (!Number.isFinite(spanMs) || spanMs < 0) return '';
  const minutes = Math.min(999, Math.max(1, Math.round(spanMs / 60000)));
  const line = `loop=stall(fails=${failures},distinct=${distinct},span=${minutes}m)`;
  return line.length <= MAX_LOOP_LINE ? line : '';
}

// A provider-returned object can be a Proxy or carry throwing getters. Each
// read-only scar/loop line is isolated so a malformed summary drops only that
// line and never breaks the [ENV] card. Provider selection priority is
// unchanged: the newest provider returning an object still wins; older healthy
// providers resume once the bad one is removed (or throws / returns non-object).
function safeSignalText(renderLine) {
  try {
    return renderLine();
  } catch {
    return '';
  }
}

function seedWorkspaceSeq(session, state) {
  if (state.workspaceSeeded) return;
  state.workspaceSeeded = true;
  try {
    if (typeof session?.snapshotEvents !== 'function') return;
    const end = Number.isInteger(session.seq) ? session.seq : undefined;
    const start = end === undefined ? undefined : Math.max(0, end - 100);
    const events = session.snapshotEvents(start, end);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'workspace/changes') {
        state.workspaceSeq = events[index].seq;
        break;
      }
    }
  } catch {
    // Seeding is optional; later workspace/changes events still update state.
  }
}

function readSensors(ctx, session, config, state) {
  const data = {};
  if (config.sensors.length === 0) return data;
  const agent = safeAgent(ctx, session);
  const enabled = (sensor) => config.sensors.includes(sensor);

  if (enabled('goal')) {
    data.goal = safeCall(() => (agent ? ctx.get?.('goals')?.get?.(agent) : undefined));
  }
  if (enabled('plan')) {
    data.plan = safeCall(() => (agent ? ctx.get?.('planMode')?.get?.(agent) : undefined));
  }
  if (enabled('jobs')) {
    const active = safeCall(() => (ctx.get?.('jobs')?.list?.(session.id) || [])
      .filter((job) => job.status === 'running' || job.status === 'stopping'));
    if (Array.isArray(active) && active.length > 0) {
      data.jobs = {
        running: active.filter((job) => job.status === 'running').length,
        stopping: active.filter((job) => job.status === 'stopping').length,
      };
    }
  }
  if (enabled('team')) {
    const tasks = safeCall(() => {
      if (!agent) return undefined;
      const service = ctx.get?.('agentTeams');
      if (!service) return undefined;
      if (typeof service.isEnabled === 'function' && !service.isEnabled(agent)) return undefined;
      return service.listTasks?.(agent);
    });
    if (Array.isArray(tasks) && tasks.length > 0) {
      data.team = {
        pending: tasks.filter((task) => task.status === 'pending').length,
        inProgress: tasks.filter((task) => task.status === 'in_progress').length,
        completed: tasks.filter((task) => task.status === 'completed').length,
      };
    }
  }
  if (enabled('subagents')) {
    const capacity = safeCall(() => (agent ? ctx.get?.('subagents')?.capacityOf?.(agent) : undefined));
    if (capacity && Number.isFinite(capacity.running) && capacity.running > 0) {
      data.subagents = capacity;
    }
  }
  if (enabled('workspace') && state.workspaceSeq !== undefined) {
    const summary = safeCall(() => ctx.get?.('workspaceChanges')?.summary?.(session.id, state.workspaceSeq));
    if (summary && Number.isFinite(summary.total) && summary.total > 0) data.workspace = summary;
  }
  return data;
}

function renderGoalLine(goal) {
  if (!goal) return '';
  let line = `goal=${typeof goal.phase === 'string' ? goal.phase : '?'}`;
  if (Number.isFinite(goal.roundsStarted) && Number.isFinite(goal.maxGoalRounds)) {
    line += ` ${goal.roundsStarted}/${goal.maxGoalRounds}`;
  }
  if (goal.phase === 'blocked' && typeof goal.blockedReason?.code === 'string') {
    line += `(${goal.blockedReason.code})`;
  }
  if (typeof goal.objective === 'string' && goal.objective.trim()) {
    line += ` "${clip(goal.objective, 36).replace(/"/g, "'")}"`;
  }
  return line;
}

function renderPlanLine(plan) {
  if (!plan || (!plan.active && !plan.pending)) return '';
  return `plan=${plan.active ? 'active' : 'idle'}${plan.pending ? '+pending' : ''}`;
}

function renderJobsLine(jobs) {
  if (!jobs) return '';
  let line = `jobs=${jobs.running}run`;
  if (jobs.stopping > 0) line += `+${jobs.stopping}stop`;
  return line;
}

function renderTeamLine(team) {
  if (!team) return '';
  return `team=pending${team.pending}/progress${team.inProgress}/done${team.completed}`;
}

function renderSubagentsLine(subagents) {
  if (!subagents) return '';
  const limit = Number.isFinite(subagents.limit) ? `/${subagents.limit}` : '';
  return `sub=${subagents.running}${limit}`;
}

function renderWorkspaceLine(workspace, config) {
  if (!workspace) return '';
  const files = Array.isArray(workspace.files) ? workspace.files : [];
  const names = files.slice(0, config.workspaceFiles)
    .map((file) => clip(file?.display ?? file?.path ?? '', 48))
    .filter(Boolean);
  const count = Number.isFinite(workspace.total) ? workspace.total : files.length;
  if (count <= 0) return '';
  const turn = Number.isFinite(workspace.turn) ? `turn ${workspace.turn} ` : '';
  const added = Number.isFinite(workspace.added) ? workspace.added : 0;
  const deleted = Number.isFinite(workspace.deleted) ? workspace.deleted : 0;
  let line = `ws=${turn}files=${count} +${added}/-${deleted}`;
  // Large change sets are summarized by count only: listing paths costs tokens
  // without adding much actionability once the set is already broad.
  if (count <= config.workspaceListThreshold && names.length > 0) {
    line += ` paths=${names.join(',')}${count > names.length ? '…' : ''}`;
  }
  return line;
}

function renderFeedbackLine(state, config) {
  if (!config.sensors.includes('feedback') || !state) return '';
  const parts = [];
  const last = state.lastTurn;
  if (last) {
    if (Number.isFinite(last.toolErrors) && last.toolErrors > 0) {
      const tool = last.lastErrorTool ? `(last=${last.lastErrorTool})` : '';
      parts.push(`prev:toolErr=${last.toolErrors}${tool}`);
    }
    if (last.reason && last.reason !== 'completed') parts.push(`prev:end=${last.reason}`);
  }
  if (state.current.toolErrors > 0) {
    const tool = state.current.lastErrorTool ? `(last=${state.current.lastErrorTool})` : '';
    parts.push(`cur:toolErr=${state.current.toolErrors}${tool}`);
  }
  return parts.length > 0 ? `fb=${parts.join('; ')}` : '';
}

// Utility order for the optional budget. Higher-value, usually shorter
// operational signals (errors, plan mode, background jobs) survive before
// coordination/workspace detail.
function renderSignals(sensorData, feedback, config, netSample, subagent = false, scar) {
  return [
    { key: 'fb', priority: 100, text: renderFeedbackLine(feedback, config) },
    { key: 'scar', priority: 98, text: subagent ? '' : safeSignalText(() => renderScarLine(scar, config)) },
    { key: 'loop', priority: 97, text: subagent ? '' : safeSignalText(() => renderLoopLine(scar, config)) },
    { key: 'net', priority: 96, text: config.network ? formatNetLine(netSample) : '' },
    { key: 'web', priority: 95, text: renderWebLine(feedback) },
    { key: 'plan', priority: 94, text: subagent ? '' : renderPlanLine(sensorData.plan) },
    { key: 'jobs', priority: 90, text: subagent ? '' : renderJobsLine(sensorData.jobs) },
    { key: 'goal', priority: 85, text: subagent ? '' : renderGoalLine(sensorData.goal) },
    { key: 'ws', priority: 80, text: renderWorkspaceLine(sensorData.workspace, config) },
    { key: 'team', priority: 70, text: subagent ? '' : renderTeamLine(sensorData.team) },
    { key: 'sub', priority: 60, text: subagent ? '' : renderSubagentsLine(sensorData.subagents) },
  ].filter((signal) => signal.text);
}

// Best-effort bounded note suffix. It never evicts a selected signal or the
// core header: when there is no room it returns '', leaving the base card
// exactly as before. Names are sensor keys, never values or file contents.
function formatEvictionList(keys, capacity) {
  if (!Number.isFinite(capacity) || capacity <= 0 || !Array.isArray(keys) || keys.length === 0) return '';
  const unique = [...new Set(keys)];
  for (let named = Math.min(5, unique.length); named >= 1; named -= 1) {
    const rest = unique.length - named;
    const list = `evicted=${unique.slice(0, named).join(',')}${rest > 0 ? `+${rest}` : ''}`;
    if (list.length <= capacity) return list;
  }
  const countOnly = `evicted=${unique.length}`;
  return countOnly.length <= capacity ? countOnly : '';
}

export function buildEnvSnapshot(ctx, session, rawConfig = {}, state, netSample = null, subagent = false) {
  const config = normalizeConfig(rawConfig);
  const feedback = state || createFeedbackState();
  if (config.sensors.includes('workspace')) seedWorkspaceSeq(session, feedback);
  const sensorData = readSensors(ctx, session, config, feedback);

  const preset = currentPreset(ctx, session);
  const route = safeRoute(session);
  const pressure = safePressure(ctx, session);
  const usage = safeUsage(ctx, session);
  const turn = safeTurn(ctx, session);

  const routeProvider = typeof route?.provider === 'string' ? route.provider : undefined;
  const routeModel = typeof route?.model === 'string' ? route.model : undefined;
  const identity = [];
  if (preset) identity.push(`preset=${preset}`);
  if (routeProvider) identity.push(`route=${routeProvider}/${routeModel || '?'}`);
  if (routeProvider === 'zhao') identity.push('gateway=zhao');

  const contextWindow = Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0
    ? pressure.contextWindow
    : undefined;
  const pressureTokens = Number.isFinite(pressure.projectedTokens)
    ? pressure.projectedTokens
    : Number.isFinite(pressure.pressureTokens) ? pressure.pressureTokens : undefined;
  const pct = pressureTokens !== undefined && contextWindow !== undefined
    ? Math.max(0, Math.min(100, Math.round((100 * pressureTokens) / contextWindow)))
    : undefined;
  const pressureLower = pct === undefined ? undefined : Math.floor(pct / config.pressureBand) * config.pressureBand;
  const pressureUpper = pressureLower === undefined ? undefined : Math.min(100, pressureLower + config.pressureBand);

  const usageInput = usage && Number.isFinite(usage.uncachedInputTokens)
    ? usage.uncachedInputTokens
      + (Number.isFinite(usage.cacheReadTokens) ? usage.cacheReadTokens : 0)
      + (Number.isFinite(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0)
    : undefined;
  const usageOutput = usage && Number.isFinite(usage.outputTokens) ? usage.outputTokens : undefined;

  const core = [subagent
    ? '[ENV-SUB] role=subagent'
    : (identity.length > 0 ? `[ENV] ${identity.join(' ')}` : '[ENV]')];
  const meta = [];
  if (Number.isFinite(turn)) meta.push(`turn=${turn}`);
  if (pressureLower !== undefined) {
    meta.push(`ctx=${pressureLower}-${pressureUpper}%`);
  } else if (contextWindow !== undefined) {
    meta.push(`window=${compactNumber(contextWindow)}`);
  }
  if (pressureLower !== undefined && contextWindow !== undefined) meta.push(`window=${compactNumber(contextWindow)}`);
  if (usageInput !== undefined) {
    const inputBand = usageBandFor(usageInput, config.usageBand);
    const outputBand = usageBandFor(usageOutput ?? 0, config.usageBand);
    meta.push(`usage=in${bandValue(usageInput, inputBand)}/out${bandValue(usageOutput ?? 0, outputBand)}`);
  }
  if (config.hardware) {
    const hardware = formatHardware();
    if (hardware) meta.push(`hw=${hardware}`);
  }
  if (meta.length > 0) core.push(meta.join(' '));

  const scar = subagent ? undefined : readScarSense(session);
  const signals = renderSignals(sensorData, feedback, config, netSample, subagent, scar);
  const note = 'note=host-injected; tokenMeter est/last (banded); not billing; omitted=unknown';

  const lines = [...core];
  let optionalUsed = 0;
  const skipped = [];
  for (const signal of signals) {
    const cost = signal.text.length + 1;
    if (optionalUsed + cost > config.optionalBudget) {
      skipped.push(signal.key);
      continue;
    }
    const candidate = [...lines, signal.text, note].join('\n');
    if (candidate.length > config.maxChars) {
      skipped.push(signal.key);
      continue;
    }
    lines.push(signal.text);
    optionalUsed += cost;
  }
  lines.push(note);
  const text = lines.join('\n');
  // State only that known, non-empty signals were omitted and (when it fits)
  // which sensor keys. This adds no optionalBudget charge and cannot displace
  // a signal that already fit; absent sensors are never listed.
  if (skipped.length > 0 && text.length <= config.maxChars) {
    const room = config.maxChars - text.length;
    const fullList = formatEvictionList(skipped, Number.MAX_SAFE_INTEGER);
    if (` ${fullList}`.length <= room) return `${text} ${fullList}`;
    // Tight budget: trade the generic unknown marker for concrete eviction
    // info when that fits. Never trade a selected signal or the core header.
    const unknownMarker = 'omitted=unknown';
    if (text.endsWith(unknownMarker)) {
      const replacement = formatEvictionList(skipped, room + unknownMarker.length);
      if (replacement) return `${text.slice(0, -unknownMarker.length)}${replacement}`;
    }
  }
  if (text.length <= config.maxChars) return text;
  return `${text.slice(0, Math.max(0, config.maxChars - 1))}…`;
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config);
  if (!settings.enabled) return () => {};
  if (!ctx?.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ZHAO_ENV_NO_SYSTEM_PROMPT: zhao-env-context requires ctx.systemPrompt.context');
  }
  const monitor = settings.network
    ? createNetMonitor({
        host: settings.networkHost,
        port: settings.networkPort,
        samples: settings.networkSamples,
        timeoutMs: settings.networkTimeoutMs,
        gapMs: settings.networkGapMs,
        refreshMs: settings.networkRefreshMs,
      })
    : null;
  const states = new WeakMap();
  const stateFor = (session) => {
    if (!session || typeof session !== 'object') return undefined;
    let state = states.get(session);
    if (!state) {
      state = createFeedbackState();
      states.set(session, state);
    }
    return state;
  };
  let offEvent;
  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', (session, event) => {
      try {
        reduceSessionEvent(stateFor(session), event);
      } catch {
        // Keep observation failure contained outside the session feed.
      }
    });
    if (typeof off === 'function') offEvent = off;
  }
  const dispose = ctx.systemPrompt.context({
    name: 'zhao:env',
    order: 230,
    // This is an automatic organ of the 照识神 preset, not optional noise.
    // Keeping it required also protects the body from a persona-level
    // includeRuntimeContext=false accidentally suppressing ENV entirely.
    required: true,
    interpolate: false,
    text: ({ session }) => {
      if (!session) return '';
      if (!matchesPreset(session, settings.presets, presetResolver(ctx))) return '';
      const subagent = isSubagent(session);
      if (subagent && settings.includeSubagents === false) return '';
      const perceptionOnly = subagent && settings.includeSubagents === 'perception';
      return buildEnvSnapshot(ctx, session, settings, stateFor(session), latestNetSample(), perceptionOnly);
    },
  });
  return () => {
    if (monitor) monitor.dispose();
    if (typeof dispose === 'function') dispose();
    if (typeof offEvent === 'function') offEvent();
  };
}
