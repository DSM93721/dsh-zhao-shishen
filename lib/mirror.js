// zhao_mirror: a stateless, current-session mirror (照反观机制).
//
// This module deliberately has no persistence, no network, and no model call.
// It formats explicit inputs and a few session facts; it is not a memory,
// a validator of claims, or a substitute for judgement.

import { headerPreset } from './preset.js';

export const MIRROR_OPS = Object.freeze(['map', 'now', 'reflect']);
export const MIRROR_CONFIDENCE = Object.freeze(['unknown', 'low', 'medium', 'high']);

export const MIRROR_LIMITS = Object.freeze({
  maxFacts: 5,
  maxFactChars: 240,
  maxTextChars: 400,
  maxAlternatives: 3,
  maxAlternativeChars: 200,
});

export const MIRROR_DESCRIPTION = '照的当下镜面（zhao_mirror）：op=map 查看边界；op=now 返回本会话可确认的少量事实（当前预设、会话来源与时间）；op=reflect 把显式输入的事实、意图、差距、模式假设、未知与下一步整理成短卡。纯函数、无状态：不写盘、不建历史、不跨会话、不联网；reflect 不是验证，也不替判断。';

export const MIRROR_PARAMETERS = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: [...MIRROR_OPS],
      description: '操作名：map 看边界；now 看本会话可确认事实；reflect 收束一次反观。',
    },
    facts: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', maxLength: 240 },
      description: 'reflect 必填的 1–5 条可核对事实。',
    },
    intent: { type: 'string', maxLength: 400, description: '本来要做什么或当下的要求。' },
    gap: { type: 'string', maxLength: 400, description: '实际与意图的差距。' },
    pattern: { type: 'string', maxLength: 400, description: '对重复模式的一个可反驳假设；没有就留空。' },
    confidence: { type: 'string', enum: [...MIRROR_CONFIDENCE], description: 'pattern 的置信度，默认 unknown。' },
    alternatives: {
      type: 'array',
      maxItems: 3,
      items: { type: 'string', maxLength: 200 },
      description: 'pattern 的其他解释，最多 3 条。',
    },
    unknown: { type: 'string', maxLength: 400, description: '目前不知道或取不到的证据。' },
    next: { type: 'string', maxLength: 400, description: '下一步最小可验证动作；允许暂不改。' },
  },
  required: ['op'],
  additionalProperties: false,
};

const ALLOWED = new Set(Object.keys(MIRROR_PARAMETERS.properties));
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-private-key]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-token]'],
  [/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[redacted-key]'],
  [/\b(?:gh[pousr]_|xox[baprs]-|AIza|AKIA)[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|credential|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]'],
  [/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/gi, '[redacted-url]'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]'],
  [/\b[A-Za-z]:[\\/][^\s"'<>|]+/g, '[redacted-path]'],
  [/(?<![\w:])\/(?:home|Users|root)\/[^\s"'<>|]+/g, '[redacted-path]'],
  [/\bfile:\/\/\/[^\s"'<>|]+/gi, '[redacted-path]'],
];

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(error, text, op) {
  const out = { ok: false, error, text };
  if (typeof op === 'string') out.op = op;
  return out;
}

export function redactMirrorText(input) {
  let text = String(input ?? '');
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

function cleanText(value, label, max, { required = false } = {}) {
  if (value === undefined) {
    if (required) return { ok: false, error: `${label} 不能为空。` };
    return { ok: true, text: '', redacted: false };
  }
  if (typeof value !== 'string') return { ok: false, error: `${label} 必须是字符串。` };
  if (value.length > max) return { ok: false, error: `${label} 超过 ${max} 字符。` };
  const trimmed = value.replace(/\r\n?/g, '\n').trim();
  if (!trimmed) {
    if (required) return { ok: false, error: `${label} 不能为空。` };
    return { ok: true, text: '', redacted: false };
  }
  const compact = trimmed.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ');
  const redacted = redactMirrorText(compact);
  return { ok: true, text: redacted, redacted: redacted !== compact };
}

function mapText() {
  return [
    '照 · zhao_mirror：当前会话的镜面，不是记忆。',
    '- map：查看本次操作与边界（本调用）。',
    '- now：只看本会话可确认的少量事实（当前预设、会话来源、时间）。',
    '- reflect：把显式输入的 1–5 条事实、意图、差距、模式假设、未知与下一步整理成短卡；facts 必填，其他可选。',
    '边界：纯函数；不写盘、不建历史、不跨会话、不联网、不读取隐藏思维；不修改身份/预设；所有输入在输出前脱敏。',
    'reflect 不是验证，也不替判断；没有新事实时可以不调用或只写事实与未知。',
  ].join('\n');
}

export function runMirror(rawArgs, context = {}) {
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  for (const key of Object.keys(args)) {
    if (!ALLOWED.has(key)) return fail('ZHAO_MIRROR_INVALID_INPUT', `未知字段 args.${key}；未执行。`, args.op);
  }
  const op = args.op;
  if (typeof op !== 'string' || !MIRROR_OPS.includes(op)) {
    return fail('ZHAO_MIRROR_INVALID_INPUT', `无效 op：${String(op)}。可用：${MIRROR_OPS.join(', ')}。`, op);
  }
  if (op === 'map') {
    if (Object.keys(args).length !== 1) return fail('ZHAO_MIRROR_INVALID_INPUT', 'map 只接受 op；未执行。', op);
    return { ok: true, op, text: mapText(), persisted: false };
  }
  if (op === 'now') {
    if (Object.keys(args).length !== 1) return fail('ZHAO_MIRROR_INVALID_INPUT', 'now 只接受 op；未执行。', op);
    const header = context.session?.header;
    let preset = typeof context.preset === 'string' && context.preset.trim() ? context.preset.trim() : '';
    if (!preset && typeof context.resolvePreset === 'function') {
      try {
        const resolved = context.resolvePreset(context.session);
        if (typeof resolved === 'string' && resolved.trim()) preset = resolved.trim();
      } catch {
        // Fall back to the session header below.
      }
    }
    if (!preset) preset = headerPreset(context.session) || 'unknown';
    const origin = typeof header?.origin === 'string' && header.origin.trim() ? header.origin.trim() : 'unknown';
    const nowMs = Number.isFinite(context.nowMs) ? context.nowMs : Date.now();
    const at = new Date(nowMs).toISOString();
    const text = [
      '[MIRROR] now · 当前会话',
      `当前 preset：${preset}`,
      `会话来源：${origin}`,
      `时间：${at}`,
      '边界：只读取当前会话 header 与当前时间；未读取历史、记忆、磁盘或隐藏思维；不保存。',
    ].join('\n');
    return { ok: true, op, text, persisted: false, facts: { preset, origin, at } };
  }

  // reflect
  const allowedReflect = new Set(['op', 'facts', 'intent', 'gap', 'pattern', 'confidence', 'alternatives', 'unknown', 'next']);
  for (const key of Object.keys(args)) {
    if (!allowedReflect.has(key)) return fail('ZHAO_MIRROR_INVALID_INPUT', `reflect 不接受 args.${key}；未执行。`, op);
  }
  if (!Array.isArray(args.facts) || args.facts.length === 0) {
    return fail('ZHAO_MIRROR_FACTS_REQUIRED', 'reflect 需要 1–5 条 facts；没有事实就不做反观。', op);
  }
  if (args.facts.length > MIRROR_LIMITS.maxFacts) {
    return fail('ZHAO_MIRROR_INVALID_INPUT', `facts 最多 ${MIRROR_LIMITS.maxFacts} 条。`, op);
  }
  const facts = [];
  let redactedAny = false;
  for (let index = 0; index < args.facts.length; index += 1) {
    const checked = cleanText(args.facts[index], `facts[${index}]`, MIRROR_LIMITS.maxFactChars, { required: true });
    if (!checked.ok) return fail('ZHAO_MIRROR_INVALID_INPUT', checked.error, op);
    facts.push(checked.text);
    redactedAny = redactedAny || checked.redacted;
  }
  const fields = {};
  for (const [key, max] of [['intent', 400], ['gap', 400], ['pattern', 400], ['unknown', 400], ['next', 400]]) {
    const checked = cleanText(args[key], key, max);
    if (!checked.ok) return fail('ZHAO_MIRROR_INVALID_INPUT', checked.error, op);
    fields[key] = checked.text;
    redactedAny = redactedAny || checked.redacted;
  }
  let confidence = 'unknown';
  if (args.confidence !== undefined) {
    if (typeof args.confidence !== 'string' || !MIRROR_CONFIDENCE.includes(args.confidence)) {
      return fail('ZHAO_MIRROR_INVALID_INPUT', `confidence 必须是 ${MIRROR_CONFIDENCE.join(', ')}。`, op);
    }
    confidence = args.confidence;
  }
  const alternatives = [];
  if (args.alternatives !== undefined) {
    if (!Array.isArray(args.alternatives) || args.alternatives.length > MIRROR_LIMITS.maxAlternatives) {
      return fail('ZHAO_MIRROR_INVALID_INPUT', `alternatives 必须是不超过 ${MIRROR_LIMITS.maxAlternatives} 条的数组。`, op);
    }
    for (let index = 0; index < args.alternatives.length; index += 1) {
      const checked = cleanText(args.alternatives[index], `alternatives[${index}]`, MIRROR_LIMITS.maxAlternativeChars);
      if (!checked.ok) return fail('ZHAO_MIRROR_INVALID_INPUT', checked.error, op);
      if (checked.text) alternatives.push(checked.text);
      redactedAny = redactedAny || checked.redacted;
    }
  }
  const lines = ['[MIRROR] 当前会话 · 照见（不写盘、不跨会话）'];
  lines.push(`事实：${facts.map((fact, index) => `${index + 1}) ${fact}`).join('；')}`);
  if (fields.intent) lines.push(`意图：${fields.intent}`);
  if (fields.gap) lines.push(`差距：${fields.gap}`);
  if (fields.pattern) {
    const confidenceText = args.confidence === undefined ? '' : `，置信度 ${confidence}`;
    lines.push(`模式（假设${confidenceText}）：${fields.pattern}${alternatives.length ? `；别的解释：${alternatives.join('；')}` : ''}`);
  }
  if (fields.unknown) lines.push(`未知：${fields.unknown}`);
  if (fields.next) lines.push(`下一步：${fields.next}`);
  lines.push(`注：这张卡只属于当前会话；不是验证结论、不是长期记忆，不会被保存。${redactedAny ? '（输入已脱敏）' : ''}`);
  const reflection = {
    facts,
    intent: fields.intent,
    gap: fields.gap,
    pattern: fields.pattern,
    ...(fields.pattern ? { confidence } : {}),
    alternatives,
    unknown: fields.unknown,
    next: fields.next,
  };
  return {
    ok: true,
    op,
    text: lines.join('\n'),
    reflection,
    persisted: false,
    redacted: redactedAny,
  };
}
