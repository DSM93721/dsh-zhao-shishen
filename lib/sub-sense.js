// 照 · 识神 / zhao-sub-sense — independent subagent perception auto layer.
// It is loaded as a child of the Zhao mode's tool plugin, reads no Yuanshen or
// Shishen package at runtime, and never emits for root sessions. With no
// explicit `presets` filter it follows whichever mode mounts it.

import os from 'node:os';

export const name = 'zhao-sub-sense';
export const inject = ['systemPrompt', 'agents'];

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const DEFAULTS = Object.freeze({
  enabled: true,
  presets: Object.freeze([]),
  maxChars: 640,
  webMemoMax: 8,
  webMemoTtlMs: 30 * 60 * 1000,
});

export function normalizeConfig(raw = {}) {
  if (!isRecord(raw)) throw new TypeError('zhao-sub-sense: config must be an object');
  const allowed = new Set(Object.keys(DEFAULTS));
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new TypeError(`zhao-sub-sense: unknown config key ${key}`);
  const enabled = raw.enabled === undefined ? DEFAULTS.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-sub-sense: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new TypeError('zhao-sub-sense: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const maxChars = raw.maxChars === undefined ? DEFAULTS.maxChars : raw.maxChars;
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 1600) throw new TypeError('zhao-sub-sense: maxChars must be 200..1600');
  const webMemoMax = raw.webMemoMax === undefined ? DEFAULTS.webMemoMax : raw.webMemoMax;
  if (!Number.isInteger(webMemoMax) || webMemoMax < 1 || webMemoMax > 16) throw new TypeError('zhao-sub-sense: webMemoMax must be 1..16');
  const webMemoTtlMs = raw.webMemoTtlMs === undefined ? DEFAULTS.webMemoTtlMs : raw.webMemoTtlMs;
  if (!Number.isInteger(webMemoTtlMs) || webMemoTtlMs < 60000 || webMemoTtlMs > 2 * 60 * 60 * 1000) {
    throw new TypeError('zhao-sub-sense: webMemoTtlMs must be 60000..7200000');
  }
  return { enabled, presets: [...new Set(presets.map((item) => item.trim()))], maxChars, webMemoMax, webMemoTtlMs };
}

const clip = (value, max) => {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
};
const isSubagent = (session) => {
  const header = session?.header || {};
  return header.origin === 'subagent' || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
};

export function currentPreset(ctx, session) {
  const header = typeof session?.header?.agentPreset === 'string' ? session.header.agentPreset.trim() : '';
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets;
    if (service && typeof service.presetForSession === 'function') {
      const id = service.presetForSession(session);
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
  } catch { /* fall back to header */ }
  return header || undefined;
}

export function createState() {
  return {
    current: { toolCalls: 0, toolErrors: 0, lastErrorTool: undefined },
    callNames: new Map(),
    callHosts: new Map(),
    webHosts: new Map(),
  };
}

function fetchHost(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const value = parsed && typeof parsed === 'object' ? parsed.url : undefined;
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
    const host = new URL(value).hostname.toLowerCase().replace(/^www\./, '');
    return host && /^[a-z0-9.-]+$/.test(host) ? clip(host, 32) : undefined;
  } catch {
    return undefined;
  }
}

function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.map((part) => typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean).join(' ').slice(0, 1200);
}

export function classifyOutcome(data) {
  const message = data?.message;
  if (!data?.error && !message?.isError) return 'ok';
  const error = data?.error;
  const errorText = typeof error === 'string' ? error : [error?.code, error?.message, error?.type].filter(Boolean).join(' ');
  const text = `${errorText} ${messageText(message)}`.slice(0, 1600);
  if (/timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|aborted/i.test(text)) return 'timeout';
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return '429';
  if (/\b403\b|forbidden|access denied/i.test(text)) return '403';
  if (/\b401\b|unauthori[sz]ed|login|log in|sign.?in/i.test(text)) return 'login';
  if (/\b404\b|not found/i.test(text)) return '404';
  return 'err';
}

function noteWeb(state, host, outcome, settings) {
  if (!host) return;
  const now = Date.now();
  for (const [key, entry] of state.webHosts) {
    if (!entry || now - entry.at > settings.webMemoTtlMs) state.webHosts.delete(key);
  }
  const previous = state.webHosts.get(host);
  state.webHosts.delete(host);
  state.webHosts.set(host, {
    cls: outcome,
    at: now,
    count: previous && previous.cls === outcome ? (previous.count || 1) + 1 : 1,
  });
  while (state.webHosts.size > settings.webMemoMax) state.webHosts.delete(state.webHosts.keys().next().value);
}

export function reduceEvent(state, event, settings = DEFAULTS) {
  if (!state || !event || typeof event.type !== 'string') return state;
  try {
    if (event.type === 'turn/start') {
      state.current = { toolCalls: 0, toolErrors: 0, lastErrorTool: undefined };
      state.callNames.clear();
      state.callHosts.clear();
    } else if (event.type === 'tool/call') {
      state.current.toolCalls += 1;
      const callId = event.data?.callId;
      const toolName = event.data?.name;
      if (callId !== undefined && toolName !== undefined) {
        state.callNames.set(String(callId), clip(toolName, 32));
        if (toolName === 'web_fetch') {
          const host = fetchHost(event.data?.arguments);
          if (host) state.callHosts.set(String(callId), host);
        }
      }
    } else if (event.type === 'tool/result') {
      const data = event.data;
      const message = data?.message;
      const callId = message?.toolCallId ?? data?.callId;
      const toolName = callId === undefined ? undefined : state.callNames.get(String(callId));
      if (data?.error || message?.isError) {
        state.current.toolErrors += 1;
        if (toolName) state.current.lastErrorTool = toolName;
      }
      if (toolName === 'web_fetch' && callId !== undefined) {
        const host = state.callHosts.get(String(callId));
        if (host) noteWeb(state, host, classifyOutcome(data), settings);
      }
      if (callId !== undefined) {
        state.callHosts.delete(String(callId));
        state.callNames.delete(String(callId));
      }
    }
  } catch { /* observation must never affect event delivery */ }
  return state;
}

function webLine(state, settings) {
  if (!state?.webHosts?.size) return '';
  const now = Date.now();
  const entries = [];
  for (const [host, entry] of state.webHosts) {
    if (!entry || now - entry.at > settings.webMemoTtlMs) state.webHosts.delete(host);
    else entries.push([host, entry]);
  }
  entries.reverse();
  const parts = [];
  let used = 4;
  for (const [host, entry] of entries) {
    const part = `${clip(host, 28)}:${entry.cls}${entry.count > 1 ? `x${entry.count}` : ''}`;
    if (used + part.length + 1 > 110) break;
    parts.push(part);
    used += part.length + 1;
  }
  return parts.length ? `web=${parts.join(',')}` : '';
}

const compactNumber = (value) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(value % 1_000_000 ? 1 : 0)}M`
  : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
const HARDWARE = (() => {
  try {
    const cpus = os.cpus()?.length || 0;
    const ram = Math.round(os.totalmem() / (1024 ** 3) * 10) / 10;
    return `cpu${cpus}t/ram${Number.isFinite(ram) ? ram : '?'}G`;
  } catch { return ''; }
})();

function buildText(ctx, session, state, settings) {
  const lines = ['[ENV-SUB] role=subagent'];
  const meta = [];
  try {
    const turn = ctx.agents?.turnBoundaryOf?.(session)?.lastTurn;
    if (Number.isFinite(turn)) meta.push(`turn=${turn}`);
  } catch { /* unknown */ }
  try {
    const pressure = ctx.get?.('tokenMeter')?.contextPressure?.(session) || {};
    const window = Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0 ? pressure.contextWindow : undefined;
    const tokens = Number.isFinite(pressure.projectedTokens) ? pressure.projectedTokens
      : Number.isFinite(pressure.pressureTokens) ? pressure.pressureTokens : undefined;
    if (tokens !== undefined && window !== undefined) {
      const pct = Math.max(0, Math.min(100, Math.round(100 * tokens / window)));
      const lower = Math.floor(pct / 10) * 10;
      meta.push(`ctx=${lower}-${Math.min(100, lower + 10)}%`);
    }
    if (window !== undefined) meta.push(`window=${compactNumber(window)}`);
  } catch { /* unknown */ }
  if (HARDWARE) meta.push(`hw=${HARDWARE}`);
  if (meta.length) lines.push(meta.join(' '));
  const fb = state.current;
  if (fb.toolCalls > 0 || fb.toolErrors > 0) {
    const suffix = fb.toolErrors > 0 && fb.lastErrorTool ? `(last=${fb.lastErrorTool})` : '';
    lines.push(`fb=cur:toolCalls=${fb.toolCalls} toolErr=${fb.toolErrors}${suffix}`);
  }
  const web = webLine(state, settings);
  if (web) lines.push(web);
  lines.push('note=host-injected; zhao-sub-sense; observation-only; omitted=unknown');
  const text = lines.join('\n');
  return text.length <= settings.maxChars ? text : `${text.slice(0, settings.maxChars - 1)}…`;
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config);
  if (!settings.enabled) return () => {};
  if (!ctx?.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ZHAO_SUB_SENSE_NO_SYSTEM_PROMPT: requires ctx.systemPrompt.context');
  }
  const states = new WeakMap();
  const stateFor = (session) => {
    if (!session || typeof session !== 'object') return createState();
    if (!states.has(session)) states.set(session, createState());
    return states.get(session);
  };
  let offEvent;
  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', (session, event) => reduceEvent(stateFor(session), event, settings));
    if (typeof off === 'function') offEvent = off;
  }
  const dispose = ctx.systemPrompt.context({
    name: 'zhao:sub-sense',
    order: 229,
    required: true,
    interpolate: false,
    text: ({ session }) => {
      if (!session || !isSubagent(session)) return '';
      const preset = currentPreset(ctx, session);
      if (settings.presets.length > 0 && !settings.presets.includes('*') && !settings.presets.includes(preset)) return '';
      return buildText(ctx, session, stateFor(session), settings);
    },
  });
  return () => {
    if (typeof dispose === 'function') dispose();
    if (typeof offEvent === 'function') offEvent();
  };
}
