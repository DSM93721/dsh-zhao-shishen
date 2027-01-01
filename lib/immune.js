// Host-level Zhao immune reflex. It records repeated identical failing tool
// calls in session-local memory and blocks the next identical attempt after a
// small strike threshold. It is deliberately narrow: exact call arguments are
// hashed, failed calls are observed through the final tool-result feed, and
// blocking uses the pre-execute waterfall. No disk, network, model call, or
// hidden state is involved; a restart clears the scars.
import { createHash } from 'node:crypto';
import { presetMatches, presetResolver } from './preset.js';
import { CONTROL_ERROR_CODES, errorCodeOf as sharedErrorCodeOf } from './error-class.js';
import { registerScarSense } from './scar-sense.js';

export const name = 'zhao-immune';
export const inject = ['tools'];

export const SCAR_ERROR_CODE = 'ZHAO_SCAR_BLOCKED';
export const SCAR_TOOL = 'zhao_scar';
export const MAX_ARGS_CHARS = 32 * 1024;
export const SCAR_OPS = Object.freeze(['map', 'status', 'forgive']);

const IGNORED_TOOLS = new Set([SCAR_TOOL]);
// These failures are cancellations or policy/control outcomes, not evidence
// that the same tool call will fail again if retried.
const IGNORED_ERROR_CODES = new Set(CONTROL_ERROR_CODES);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
  mode: 'enforce',
  strikeThreshold: 2,
  cooldownMs: 120_000,
  ttlMs: 3_600_000,
  maxScars: 64,
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIntegerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function clip(value, max) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function isSubagent(session) {
  const header = session?.header || {};
  return header.origin === 'subagent'
    || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
}

function matchesPreset(session, presets, resolvePreset) {
  return presetMatches(session, presets, resolvePreset);
}

export function normalizeConfig(raw = {}) {
  if (!isObject(raw)) throw new TypeError('zhao-immune: config must be an object');
  const enabled = raw.enabled === undefined ? DEFAULT_CONFIG.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-immune: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao-immune: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = raw.includeSubagents === undefined
    ? DEFAULT_CONFIG.includeSubagents
    : raw.includeSubagents;
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao-immune: includeSubagents must be boolean or "perception"');
  }
  const mode = raw.mode === undefined ? DEFAULT_CONFIG.mode : raw.mode;
  if (mode !== 'enforce' && mode !== 'observe') {
    throw new TypeError('zhao-immune: mode must be "enforce" or "observe"');
  }
  const strikeThreshold = raw.strikeThreshold === undefined
    ? DEFAULT_CONFIG.strikeThreshold
    : raw.strikeThreshold;
  if (!isIntegerInRange(strikeThreshold, 1, 10)) {
    throw new TypeError('zhao-immune: strikeThreshold must be an integer from 1 to 10');
  }
  const cooldownMs = raw.cooldownMs === undefined ? DEFAULT_CONFIG.cooldownMs : raw.cooldownMs;
  if (!isIntegerInRange(cooldownMs, 0, 86_400_000)) {
    throw new TypeError('zhao-immune: cooldownMs must be an integer from 0 to 86400000');
  }
  const ttlMs = raw.ttlMs === undefined ? DEFAULT_CONFIG.ttlMs : raw.ttlMs;
  if (!isIntegerInRange(ttlMs, 1_000, 7 * 86_400_000)) {
    throw new TypeError('zhao-immune: ttlMs must be an integer from 1000 to 604800000');
  }
  const maxScars = raw.maxScars === undefined ? DEFAULT_CONFIG.maxScars : raw.maxScars;
  if (!isIntegerInRange(maxScars, 1, 512)) {
    throw new TypeError('zhao-immune: maxScars must be an integer from 1 to 512');
  }
  return {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
    mode,
    strikeThreshold,
    cooldownMs,
    ttlMs,
    maxScars,
  };
}

// JSON with sorted object keys so equivalent argument objects share one scar.
function canonicalJson(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean' || kind === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return 'null';
}

export function callKeyOf(exec) {
  if (!exec || typeof exec.name !== 'string' || !exec.name) return undefined;
  if (exec.arguments === undefined) return undefined;
  let serialized;
  try {
    serialized = canonicalJson(exec.arguments);
  } catch {
    return undefined;
  }
  // Oversized arguments may contain large edits or secrets; do not fingerprint
  // them into a persistent-looking immune record.
  if (serialized.length > MAX_ARGS_CHARS) return undefined;
  return createHash('sha256')
    .update(`${exec.name}\u0000${serialized}`)
    .digest('hex');
}

function errorCodeOf(result) {
  const structured = sharedErrorCodeOf(result);
  if (structured) return { code: clip(structured, 40), structured: true };
  if (typeof result?.error?.message === 'string' && result.error.message) {
    return { code: clip(result.error.message, 60), structured: false };
  }
  return { code: 'ERROR', structured: false };
}

function errorMessageOf(result) {
  const message = result?.error?.message;
  return typeof message === 'string' ? clip(message, 120) : '';
}

function sessionOf(exec) {
  const session = exec?.agent?.session;
  return session && typeof session === 'object' ? session : undefined;
}

function trackedSession(state, exec, { ignoreTool = true } = {}) {
  if (ignoreTool && IGNORED_TOOLS.has(exec?.name)) return undefined;
  const session = sessionOf(exec);
  if (!session) return undefined;
  // perception-only subagents do not get root-style immune blocking.
  if (isSubagent(session) && state.config.includeSubagents !== true) return undefined;
  if (!matchesPreset(session, state.config.presets, state.resolvePreset)) return undefined;
  return session;
}

function bucketFor(state, session) {
  let bucket = state.sessions.get(session);
  if (!bucket) {
    bucket = new Map();
    state.sessions.set(session, bucket);
  }
  return bucket;
}

function pruneBucket(state, bucket, now) {
  for (const [key, scar] of bucket) {
    if (now - scar.lastAt > state.config.ttlMs) bucket.delete(key);
  }
  while (bucket.size > state.config.maxScars) {
    let oldestKey;
    let oldestAt = Infinity;
    for (const [key, scar] of bucket) {
      if (scar.lastAt < oldestAt) {
        oldestAt = scar.lastAt;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) break;
    bucket.delete(oldestKey);
  }
}

export function createImmuneState(rawConfig = {}, options = {}) {
  const config = normalizeConfig(rawConfig);
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  return {
    config,
    resolvePreset: typeof options.resolvePreset === 'function' ? options.resolvePreset : undefined,
    sessions: new WeakMap(),
    now: () => clock(),
  };
}

/**
 * Observe one final tool outcome. A successful identical call clears its scar;
 * an error arms or reinforces it. Control/cancellation errors are ignored.
 * @returns a small diagnostic object (useful in tests), never throws on missing data.
 */
export function observeToolResult(state, exec, result, now = state.now()) {
  const session = trackedSession(state, exec);
  if (!session) return { kind: 'ignored' };
  const key = callKeyOf(exec);
  if (!key) return { kind: 'ignored' };
  const bucket = bucketFor(state, session);
  pruneBucket(state, bucket, now);
  const previous = bucket.get(key);

  if (result?.isError !== true) {
    if (previous) bucket.delete(key);
    return previous ? { kind: 'cleared', key } : { kind: 'ignored' };
  }
  const errorInfo = errorCodeOf(result);
  // Only a structured code/name may exempt a failure. A free-form message
  // that happens to spell a control code is still displayed as an error.
  if (errorInfo.structured && IGNORED_ERROR_CODES.has(errorInfo.code)) return { kind: 'ignored-control', key };
  const errorCode = errorInfo.code;

  const strikes = (previous?.strikes ?? 0) + 1;
  const block = strikes >= state.config.strikeThreshold && state.config.mode === 'enforce';
  bucket.set(key, {
    key,
    id: key.slice(0, 16),
    tool: exec.name,
    strikes,
    firstAt: previous?.firstAt ?? now,
    lastAt: now,
    errorCode,
    errorMessage: errorMessageOf(result),
    blockedUntil: block ? now + state.config.cooldownMs : 0,
  });
  pruneBucket(state, bucket, now);
  return { kind: block ? 'armed' : 'recorded', key, strikes };
}

/**
 * Decide before an identical call runs. Returns undefined to delegate to the
 * next waterfall listener, or a DSH `deny` decision carrying a stable code.
 */
export function checkBeforeTool(state, exec, now = state.now()) {
  if (state.config.mode !== 'enforce') return undefined;
  const session = trackedSession(state, exec);
  if (!session) return undefined;
  const key = callKeyOf(exec);
  if (!key) return undefined;
  const bucket = state.sessions.get(session);
  if (!bucket) return undefined;
  pruneBucket(state, bucket, now);
  const scar = bucket.get(key);
  if (!scar || !scar.blockedUntil || now >= scar.blockedUntil) return undefined;
  const seconds = Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000));
  return {
    kind: 'deny',
    reason: `ZHAO_SCAR: 相同参数的 ${scar.tool} 调用已失败 ${scar.strikes} 次（${scar.errorCode}）；该调用暂停 ${seconds}s。不要原样重试；改变做法或修正条件。如条件已变化，可调用 zhao_scar{op:"forgive",args:{id:"${scar.id}"}} 后重试。`,
    info: { name: 'ZhaoScarBlocked', code: SCAR_ERROR_CODE },
  };
}

export function inspectScars(state, session, now = state.now()) {
  if (!session) return [];
  const bucket = state.sessions.get(session);
  if (!bucket) return [];
  pruneBucket(state, bucket, now);
  return [...bucket.values()]
    .sort((left, right) => right.lastAt - left.lastAt)
    .map((scar) => ({
      id: scar.id,
      tool: scar.tool,
      errorCode: scar.errorCode,
      errorMessage: scar.errorMessage,
      strikes: scar.strikes,
      blocked: Boolean(scar.blockedUntil && now < scar.blockedUntil),
      blockedForSec: scar.blockedUntil && now < scar.blockedUntil
        ? Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000))
        : 0,
      ageSec: Math.max(0, Math.ceil((now - scar.lastAt) / 1000)),
    }));
}

// Minimal read-only summary for the ENV card. Only scars that reached the
// strike threshold (or are currently blocked) are surfaced; a single ordinary
// tool error is already visible as fb=cur:toolErr. No ids, argument hashes,
// error codes/messages or paths leave this function — only counts, tool names,
// blocked state and remaining seconds.
export function scarSenseSummary(state, session, now = state.now()) {
  if (!state || !session) return undefined;
  const bucket = state.sessions.get(session);
  if (!bucket) return undefined;
  pruneBucket(state, bucket, now);
  const threshold = state.config.strikeThreshold || 1;
  const armed = [];
  for (const scar of bucket.values()) {
    const blocked = Boolean(scar.blockedUntil && now < scar.blockedUntil);
    if (!blocked && scar.strikes < threshold) continue;
    armed.push({
      tool: typeof scar.tool === 'string' && scar.tool ? scar.tool : '?',
      blocked,
      blockedForSec: blocked ? Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000)) : 0,
      strikes: scar.strikes,
      lastAt: scar.lastAt,
    });
  }
  if (armed.length === 0) return undefined;
  armed.sort((left, right) => Number(right.blocked) - Number(left.blocked) || right.lastAt - left.lastAt);
  return {
    count: armed.length,
    blocked: armed.filter((entry) => entry.blocked).length,
    entries: armed.slice(0, 4),
  };
}

export function forgiveScars(state, session, selector = {}, now = state.now()) {
  if (!session) return 0;
  const bucket = state.sessions.get(session);
  if (!bucket) return 0;
  pruneBucket(state, bucket, now);
  if (selector.all === true) {
    const count = bucket.size;
    bucket.clear();
    return count;
  }
  if (typeof selector.id === 'string' && selector.id) {
    for (const [key, scar] of bucket) {
      if (scar.id === selector.id) {
        bucket.delete(key);
        return 1;
      }
    }
    return 0;
  }
  if (typeof selector.tool === 'string' && selector.tool) {
    let count = 0;
    for (const [key, scar] of bucket) {
      if (scar.tool === selector.tool) {
        bucket.delete(key);
        count += 1;
      }
    }
    return count;
  }
  return 0;
}

const SCAR_DESCRIPTION = [
  '照 · 免疫疤痕：查看或豁免当前会话里“同一工具 + 完全相同的参数”重复失败后形成的短期疤痕。',
  'op ∈ map/status/forgive。status 列出活跃疤痕（含 id、工具、错误码、连续失败次数、剩余封禁秒数）；forgive 需在 args 中且只指定 all、id、tool 之一。',
  '疤痕只在当前进程的会话内存中，不写磁盘、不跨会话/重启；它只记录 DSH 标记为 isError 的工具结果，软失败不计。拦截是宿主侧反射，不是模型自省；只影响预设过滤命中的会话。',
].join('\n');

const SCAR_PARAMETERS = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: [...SCAR_OPS],
      description: 'map 查看说明；status 查看当前会话疤痕；forgive 豁免。',
    },
    args: {
      type: 'object',
      additionalProperties: true,
      properties: {
        all: { type: 'boolean', description: '豁免当前会话全部疤痕。' },
        id: { type: 'string', description: '要豁免的疤痕 id（来自 status）。' },
        tool: { type: 'string', description: '豁免某个工具的全部疤痕。' },
        reason: { type: 'string', description: '可选：本次豁免的原因（仅回显，不持久化）。' },
      },
    },
  },
  required: ['op'],
  additionalProperties: false,
};

const SCAR_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    tracked: { type: 'boolean' },
    count: { type: 'integer' },
    forgiven: { type: 'integer' },
    scars: { type: 'array', items: { type: 'object', additionalProperties: true } },
    mode: { type: 'string' },
    threshold: { type: 'integer' },
    cooldownMs: { type: 'integer' },
    ttlMs: { type: 'integer' },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

function mapText(config) {
  return [
    'zhao_scar：会话内存中的重复失败疤痕。',
    'op=map|status|forgive',
    'status：列出当前会话的活跃疤痕及剩余封禁时间。',
    'forgive：args 中只给 all、id、tool 之一；条件变化后可豁免，reason 仅回显。',
    `当前配置：enabled=${config.enabled} mode=${config.mode} threshold=${config.strikeThreshold} cooldownMs=${config.cooldownMs} ttlMs=${config.ttlMs} maxScars=${config.maxScars} presets=${config.presets.length ? config.presets.join(',') : '*'}`,
    '边界：只观察 DSH isError 的工具结果；不读隐藏推理，不写文件，不跨进程；不是对错误原因的验证。',
  ].join('\n');
}

function statusText(state, tracked, scars) {
  if (!tracked) return '当前会话不在 zhao-immune 跟踪范围（preset 或 subagent 过滤）。';
  if (scars.length === 0) return `当前会话没有活跃疤痕（mode=${state.config.mode}, threshold=${state.config.strikeThreshold}）。`;
  const lines = [`当前会话有 ${scars.length} 个活跃疤痕（mode=${state.config.mode}, threshold=${state.config.strikeThreshold}）。`];
  for (const scar of scars) {
    const blocked = scar.blocked ? ` blockedFor=${scar.blockedForSec}s` : '';
    lines.push(`- id=${scar.id} tool=${scar.tool} err=${scar.errorCode} strikes=${scar.strikes}${blocked} age=${scar.ageSec}s`);
  }
  return lines.join('\n');
}

function selectorError() {
  return {
    ok: false,
    error: 'ZHAO_SCAR_INVALID_SELECTOR',
    text: 'zhao_scar(forgive) 未执行：args 中必须且只能指定 all、id、tool 之一。',
  };
}

export function executeScarTool(state, rawArgs = {}, exec) {
  const op = rawArgs?.op;
  if (!SCAR_OPS.includes(op)) {
    return {
      ok: false,
      op: String(op ?? ''),
      error: 'ZHAO_SCAR_INVALID_OP',
      text: `zhao_scar 未执行：未知 op（可用 ${SCAR_OPS.join(', ')}）。`,
    };
  }
  if (op === 'map') {
    return {
      ok: true,
      op,
      mode: state.config.mode,
      threshold: state.config.strikeThreshold,
      cooldownMs: state.config.cooldownMs,
      ttlMs: state.config.ttlMs,
      text: mapText(state.config),
    };
  }

  const session = sessionOf(exec);
  if (!session) {
    return {
      ok: false,
      op,
      error: 'ZHAO_SCAR_NO_SESSION',
      text: `zhao_scar(${op}) 无法执行：当前调用没有绑定会话。`,
    };
  }
  const tracked = Boolean(trackedSession(state, exec, { ignoreTool: false }));
  const args = isObject(rawArgs.args) ? rawArgs.args : {};

  if (op === 'status') {
    const scars = tracked ? inspectScars(state, session) : [];
    return {
      ok: true,
      op,
      tracked,
      count: scars.length,
      scars,
      mode: state.config.mode,
      threshold: state.config.strikeThreshold,
      cooldownMs: state.config.cooldownMs,
      ttlMs: state.config.ttlMs,
      text: statusText(state, tracked, scars),
    };
  }

  if (!tracked) {
    return {
      ok: false,
      op,
      tracked: false,
      error: 'ZHAO_SCAR_NOT_TRACKED',
      text: 'zhao_scar(forgive) 未执行：当前会话不在 zhao-immune 跟踪范围。',
    };
  }
  const selectors = [args.all === true, typeof args.id === 'string' && args.id.length > 0,
    typeof args.tool === 'string' && args.tool.length > 0].filter(Boolean).length;
  if (selectors !== 1) return { ...selectorError(), op, tracked: true };
  const forgiven = forgiveScars(state, session, args);
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? `；原因：${clip(args.reason, 120)}`
    : '';
  return {
    ok: true,
    op,
    tracked: true,
    forgiven,
    text: forgiven > 0
      ? `已豁免 ${forgiven} 个疤痕${reason}。`
      : '没有匹配的活跃疤痕。',
  };
}

const render = (_args, value) => [{
  type: 'text',
  text: typeof value?.text === 'string' ? value.text : JSON.stringify(value),
}];

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return () => {};
  if (!ctx || typeof ctx.on !== 'function' || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('ZHAO_IMMUNE_UNAVAILABLE: zhao-immune requires ctx.on and ctx.tools.register');
  }
  const state = createImmuneState(config, { resolvePreset: presetResolver(ctx) });
  const disposers = [];
  const published = new Map();
  const publish = (session) => {
    if (!session || typeof session !== 'object' || published.has(session)) return;
    const disposeBridge = registerScarSense(session, () => scarSenseSummary(state, session));
    if (typeof disposeBridge === 'function') published.set(session, disposeBridge);
  };

  const offResult = ctx.on('tools/result', (exec, result) => {
    try {
      const outcome = observeToolResult(state, exec, result);
      if (outcome?.kind === 'recorded' || outcome?.kind === 'armed' || outcome?.kind === 'cleared') {
        publish(sessionOf(exec));
      }
    } catch {
      // Observation must never break the tool-result feed.
    }
  });
  if (typeof offResult === 'function') disposers.push(offResult);
  const offDisposed = typeof ctx.on === 'function'
    ? ctx.on('session/disposed', (session) => {
      try {
        const disposeBridge = published.get(session);
        if (disposeBridge) {
          published.delete(session);
          disposeBridge();
        }
      } catch {
        // Best-effort cleanup of the read-only bridge.
      }
    })
    : undefined;
  if (typeof offDisposed === 'function') disposers.push(offDisposed);

  if (config.mode === 'enforce') {
    const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const decision = checkBeforeTool(state, exec);
        if (decision) return decision;
      } catch {
        // Fail open: an immune-layer error must not disable ordinary tools.
      }
      return next();
    });
    if (typeof offPre === 'function') disposers.push(offPre);
  }

  let disposeTool;
  try {
    disposeTool = ctx.tools.register({
      name: SCAR_TOOL,
      description: SCAR_DESCRIPTION,
      parameters: SCAR_PARAMETERS,
      isConcurrencySafe: (args) => args?.op !== 'forgive',
      execute: (args, exec) => executeScarTool(state, args, exec),
      host: 'independent',
      output: {
        schema: SCAR_OUTPUT,
        render,
      },
    });
  } catch (error) {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* keep cleaning up */ }
    }
    throw error;
  }
  if (typeof disposeTool === 'function') disposers.push(disposeTool);

  return () => {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch { /* keep cleaning up */ }
    }
    for (const disposeBridge of published.values()) {
      try { disposeBridge(); } catch { /* keep cleaning up */ }
    }
    published.clear();
  };
}
