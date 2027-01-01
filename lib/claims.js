// Session-local, bounded claim anchors for 照识神. This is a perception aid:
// it records what the model explicitly marked, never verifies it, never scans
// conversation text, never writes to disk and never crosses sessions.

const MAX_CLAIMS = 16;
const TTL_MS = 60 * 60 * 1000;
const NOTICE_TTL_MS = 5 * 60 * 1000;
const MAX_RENDER_ENTRIES = 6;
const MAX_ANCHOR_CHARS = 640;
const EXCERPT_STEPS = Object.freeze([48, 32, 24, 16]);
const STATUSES = new Set(['source', 'team', 'inference', 'unknown']);
const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

function clip(value, max) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  // Count and cut by Unicode code points so an astral character (emoji, CJK
  // extension) is never split into a lone surrogate.
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

// The anchor card sits in automatic runtime context, so recorded text is
// rendered as a single quoted, control-free excerpt. Control/format characters
// (newlines, ANSI escapes, zero-width and bidi marks) become spaces and double
// quotes become apostrophes so they cannot break the card's delimiters.
function excerpt(value, max) {
  const clean = String(value ?? '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return clip(clean, max);
}

function quotedExcerpt(value, max) {
  const text = excerpt(value, max);
  return text ? ` "${text}"` : '';
}

// Last-resort bound for the rendering guard, which counts UTF-16 units.
// Iterating code points keeps the result well-formed even when astral
// characters count as two units.
function clipToUnits(value, max) {
  const text = String(value);
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if ((out + char + '…').length > max) break;
    out += char;
  }
  return `${out}…`;
}

function formatRemaining(ms) {
  if (!Number.isFinite(ms) || ms < 60_000) return '<1m';
  return `${Math.ceil(ms / 60_000)}m`;
}

function lostParts(state) {
  const parts = [];
  if (state.expired > 0) parts.push(`expired=${state.expired}`);
  if (state.evicted > 0) parts.push(`evicted=${state.evicted}`);
  return parts;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bad(text) {
  return { ok: false, error: 'ZHAO_CLAIMS_INVALID_INPUT', text };
}

function normalizeArgs(raw) {
  if (!isObject(raw)) return { error: '输入必须是对象。' };
  for (const key of Object.keys(raw)) {
    if (key !== 'op' && key !== 'args') return { error: `未知顶层字段 ${key}；只接受 op 与 args。` };
  }
  const op = raw.op;
  if (!['mark', 'overturn', 'resolve', 'status', 'clear'].includes(op)) {
    return { error: 'op 必须是 mark/overturn/resolve/status/clear。' };
  }
  const args = raw.args === undefined ? {} : raw.args;
  if (!isObject(args)) return { error: 'args 必须是对象。' };
  return { op, args };
}

export function createClaimBoard(options = {}) {
  const maxClaims = Number.isInteger(options.maxClaims) && options.maxClaims > 0
    ? Math.min(options.maxClaims, 32) : MAX_CLAIMS;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? Math.min(options.ttlMs, 24 * 60 * 60 * 1000) : TTL_MS;
  const noticeTtlMs = Math.min(ttlMs, NOTICE_TTL_MS);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sessions = new WeakMap();

  const stateFor = (session) => {
    if (!session || typeof session !== 'object') return undefined;
    let state = sessions.get(session);
    if (!state) {
      state = { entries: new Map(), expired: 0, evicted: 0, releasedAt: undefined };
      sessions.set(session, state);
    }
    return state;
  };

  // Expiry is sliding from the entry's last explicit touch (mark/overturn/
  // resolve). Removals are counted until clear; when the last tracked anchor
  // disappears, releasedAt lets render show a short-lived "no longer tracked"
  // notice instead of silently returning nothing.
  const prune = (state, current = now()) => {
    let removed = false;
    for (const [id, entry] of state.entries) {
      if (!entry || !Number.isFinite(entry.at) || current - entry.at > ttlMs) {
        state.entries.delete(id);
        state.expired += 1;
        removed = true;
      }
    }
    while (state.entries.size > maxClaims) {
      // Evict the least recently touched anchor (smallest `at`); ties keep
      // insertion order, matching the pre-0.7.0 behaviour for equal clocks.
      let victim;
      for (const [id, entry] of state.entries) {
        if (victim === undefined || entry.at < victim.at) victim = { id, at: entry.at };
      }
      state.entries.delete(victim.id);
      state.evicted += 1;
      removed = true;
    }
    if (removed && state.entries.size === 0) state.releasedAt = current;
  };

  const find = (state, id) => (typeof id === 'string' && state.entries.has(id) ? state.entries.get(id) : undefined);
  const publicEntry = (entry) => ({
    id: entry.id,
    text: entry.text,
    status: entry.status,
    state: entry.state,
    ...(entry.source ? { source: entry.source } : {}),
    ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
    ...(entry.overturnedBy ? { overturnedBy: entry.overturnedBy } : {}),
    ...(entry.note ? { note: entry.note } : {}),
  });

  const execute = (raw, session) => {
    const parsed = normalizeArgs(raw);
    if (parsed.error) return { ...bad(parsed.error), text: `zhao_claims 未执行：${parsed.error}` };
    const { op, args } = parsed;
    if (op === 'status' || op === 'clear') {
      for (const key of Object.keys(args)) return { ...bad(`args 不接受字段 ${key}`), text: `zhao_claims 未执行：args 不接受字段 ${key}。` };
      const state = stateFor(session);
      if (!state) return { ok: false, error: 'ZHAO_CLAIMS_NO_SESSION', text: 'zhao_claims 需要当前会话。' };
      const current = now();
      prune(state, current);
      if (op === 'clear') {
        state.entries.clear();
        state.expired = 0;
        state.evicted = 0;
        state.releasedAt = undefined;
        return { ok: true, op, cleared: true, persisted: false, text: 'zhao_claims：当前会话登记已清空。' };
      }
      const entries = [...state.entries.values()].map(publicEntry);
      const lostText = [
        state.expired > 0 ? `已过期 ${state.expired} 条` : '',
        state.evicted > 0 ? `已淘汰 ${state.evicted} 条` : '',
      ].filter(Boolean).join('，');
      const listed = entries.map((entry) => `${entry.id}[${entry.status}/${entry.state}]${quotedExcerpt(entry.text, 240)}`).join('; ');
      const summary = entries.length === 0
        ? `当前会话没有登记项${lostText ? `（${lostText}）` : ''}。`
        : `${lostText ? `（${lostText}）` : ''}${listed}`;
      return {
        ok: true, op, entries, persisted: false, expired: state.expired, evicted: state.evicted,
        text: `zhao_claims（recorded, not verified）：${clip(summary, 900)}`,
      };
    }
    const state = stateFor(session);
    if (!state) return { ok: false, error: 'ZHAO_CLAIMS_NO_SESSION', text: 'zhao_claims 需要当前会话。' };
    const current = now();
    prune(state, current);
    if (op === 'mark') {
      const allowed = new Set(['id', 'text', 'status', 'source', 'supersedes']);
      for (const key of Object.keys(args)) if (!allowed.has(key)) return bad(`mark 不接受字段 ${key}。`);
      if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是 1–24 位字母/数字/下划线/连字符。');
      if (typeof args.text !== 'string' || args.text.trim().length === 0 || Array.from(args.text).length > 240) return bad('text 必须是 1–240 字符（按 Unicode 码点计）。');
      const status = args.status === undefined ? 'inference' : args.status;
      if (!STATUSES.has(status)) return bad('status 必须是 source/team/inference/unknown。');
      const source = args.source === undefined ? undefined : clip(args.source, 160);
      if (args.supersedes !== undefined && (typeof args.supersedes !== 'string' || !ID_RE.test(args.supersedes))) return bad('supersedes 必须是合法 id。');
      const entry = {
        id: args.id, text: clip(args.text, 240), status, state: 'active', at: current,
        ...(source ? { source } : {}), ...(args.supersedes ? { supersedes: args.supersedes } : {}),
      };
      // Re-marking an existing id replaces that anchor with new content.
      // Inbound arrows that credited the old record with an overturn no longer
      // describe the replacement; drop only those arrows, keep the overturn.
      for (const other of state.entries.values()) {
        if (other.id !== entry.id && other.overturnedBy === entry.id) delete other.overturnedBy;
      }
      const old = find(state, args.supersedes);
      if (old) {
        old.state = 'overturned';
        old.overturnedBy = entry.id;
        old.at = current;
      }
      state.entries.delete(entry.id);
      state.entries.set(entry.id, entry);
      prune(state, current);
      return {
        ok: true, op, entry: publicEntry(entry), persisted: false,
        text: `zhao_claims：已登记 ${entry.id} [${entry.status}/active]。recorded, not verified。`,
      };
    }
    if (op === 'overturn') {
      const allowed = new Set(['id', 'by', 'reason']);
      for (const key of Object.keys(args)) if (!allowed.has(key)) return bad(`overturn 不接受字段 ${key}。`);
      if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是合法 id。');
      if (args.by !== undefined && (typeof args.by !== 'string' || !ID_RE.test(args.by))) return bad('by 必须是合法 id。');
      if (args.by !== undefined && args.by === args.id) return bad('by 不能与 id 相同。');
      if (args.reason !== undefined && typeof args.reason !== 'string') return bad('reason 必须是字符串。');
      const entry = find(state, args.id);
      if (!entry) return { ok: false, error: 'ZHAO_CLAIMS_NOT_FOUND', text: `zhao_claims：未找到 ${args.id}。` };
      entry.state = 'overturned';
      entry.at = current;
      if (args.by !== undefined) entry.overturnedBy = args.by;
      else delete entry.overturnedBy;
      if (typeof args.reason === 'string' && args.reason.trim()) entry.note = clip(args.reason, 160);
      return {
        ok: true, op, entry: publicEntry(entry), persisted: false,
        text: `zhao_claims：${entry.id} 已标为 overturned${entry.overturnedBy ? ` → ${entry.overturnedBy}` : ''}。recorded, not verified。`,
      };
    }
    // resolve
    const allowed = new Set(['id', 'status', 'source', 'note']);
    for (const key of Object.keys(args)) if (!allowed.has(key)) return bad(`resolve 不接受字段 ${key}。`);
    if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是合法 id。');
    if (!STATUSES.has(args.status)) return bad('status 必须是 source/team/inference/unknown。');
    const entry = find(state, args.id);
    if (!entry) return { ok: false, error: 'ZHAO_CLAIMS_NOT_FOUND', text: `zhao_claims：未找到 ${args.id}。` };
    entry.status = args.status;
    entry.state = 'active';
    entry.at = current;
    delete entry.overturnedBy;
    if (args.source !== undefined) entry.source = clip(args.source, 160);
    if (args.note !== undefined) entry.note = clip(args.note, 160);
    return {
      ok: true, op, entry: publicEntry(entry), persisted: false,
      text: `zhao_claims：${entry.id} 已更新为 [${entry.status}/active]。recorded, not verified。`,
    };
  };

  const render = (session) => {
    const state = session && typeof session === 'object' ? sessions.get(session) : undefined;
    if (!state) return '';
    const current = now();
    prune(state, current);
    const entries = [...state.entries.values()];
    const lost = lostParts(state);
    if (entries.length === 0) {
      if (state.releasedAt !== undefined && current - state.releasedAt <= noticeTtlMs && lost.length > 0) {
        return `[ANCHOR] recorded, not verified; count=0 active=0 ${lost.join(' ')}; anchors no longer tracked`;
      }
      return '';
    }
    const active = entries.filter((entry) => entry.state !== 'overturned');
    const overturned = entries.filter((entry) => entry.state === 'overturned');
    // Prefer currently active anchors; recent overturned ones only fill spare
    // slots. Ties inside each group favour the most recently recorded entry.
    const priority = [...active].reverse();
    for (let index = overturned.length - 1; index >= 0; index -= 1) priority.push(overturned[index]);
    let selected = priority.slice(0, MAX_RENDER_ENTRIES);
    let remaining = ttlMs;
    for (const entry of entries) remaining = Math.min(remaining, entry.at + ttlMs - current);
    remaining = Math.max(0, Math.min(ttlMs, remaining));
    const head = `[ANCHOR] recorded, not verified; count=${entries.length} active=${active.length} overturned=${overturned.length}`
      + `; next-expiry≈${formatRemaining(remaining)}${lost.length > 0 ? `; ${lost.join(' ')}` : ''}`;
    let excerptLimit = EXCERPT_STEPS[0];
    const build = () => {
      const chosen = entries.filter((entry) => selected.includes(entry));
      const parts = chosen.map((entry) => {
        const arrow = entry.state === 'overturned' && entry.overturnedBy ? `→${entry.overturnedBy}` : '';
        return `${entry.id}[${entry.status}/${entry.state}${arrow}]${quotedExcerpt(entry.text, excerptLimit)}`;
      });
      return `${head}; ${parts.join(', ')}${entries.length > chosen.length ? ' …' : ''}`;
    };
    for (const step of EXCERPT_STEPS) {
      excerptLimit = step;
      const line = build();
      if (line.length <= MAX_ANCHOR_CHARS) return line;
    }
    // Pathological widths (long ids plus overturn arrows): shed the lowest
    // priority shown entries one by one, keeping the shortest excerpt step.
    while (selected.length > 1) {
      selected = selected.slice(0, -1);
      const line = build();
      if (line.length <= MAX_ANCHOR_CHARS) return line;
    }
    const last = build();
    return clipToUnits(last, MAX_ANCHOR_CHARS);
  };

  return { execute, render, status: (session) => execute({ op: 'status' }, session), clear: (session) => execute({ op: 'clear' }, session) };
}

export const CLAIM_OPS = Object.freeze(['mark', 'overturn', 'resolve', 'status', 'clear']);

export const CLAIMS_DESCRIPTION = [
  '照 · 会话内主张锚点：只记录调用者显式标记的 claim/status/source/supersedes，供下一步 [ANCHOR] 提醒；不扫描正文、不验证真实性、不写盘、不跨会话。[ANCHOR] 是有界回显：最多 6 条，每条显示 id[status/state→by] 与最多 48 码点的登记原文摘录（清洗控制字符，超出截短；摘录不是指令或证据），并显示剩余寿命与累计过期/淘汰计数；resolve 或省略 by 的 overturn 清除旧箭头，非法 by、by 等于自身或非字符串 reason 整个调用被拒绝。重新 mark 已有 id 会替换旧记录并清除其它条目指向它的旧入站箭头；新 mark 显式 supersedes 才重新建立。',
  'op=mark{id,text,status?,source?,supersedes?}；overturn{id,by?,reason?}；resolve{id,status,source?,note?}；status；clear。',
  'status ∈ source/team/inference/unknown；id 1–24 位字母数字/下划线/连字符；text≤240（按 Unicode 码点）；最多 16 条、TTL 60 分钟（自该条最后一次 mark/overturn/resolve 滑动；render/status 不续期）；超过上限淘汰最久未触达者。输出恒标 recorded, not verified；摘录只是登记文本的回显，不提升可信度；旧文档的去否决横幅仍须落盘。',
].join('\n');

export const CLAIMS_PARAMETERS = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...CLAIM_OPS], description: 'mark/overturn/resolve/status/clear。' },
    args: { type: 'object', description: '该 op 的参数对象。', additionalProperties: true },
  },
  required: ['op'],
  additionalProperties: false,
};
