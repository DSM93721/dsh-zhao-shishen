// Session-local, bounded claim anchors for 照识神. This is a perception aid:
// it records what the model explicitly marked, never verifies it, never scans
// conversation text, never writes to disk and never crosses sessions.

const MAX_CLAIMS = 16;
const TTL_MS = 60 * 60 * 1000;
const STATUSES = new Set(['source', 'team', 'inference', 'unknown']);
const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;

function clip(value, max) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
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
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sessions = new WeakMap();

  const stateFor = (session) => {
    if (!session || typeof session !== 'object') return undefined;
    let state = sessions.get(session);
    if (!state) {
      state = { entries: new Map() };
      sessions.set(session, state);
    }
    return state;
  };

  const prune = (state) => {
    const current = now();
    for (const [id, entry] of state.entries) {
      if (!entry || current - entry.at > ttlMs) state.entries.delete(id);
    }
    while (state.entries.size > maxClaims) state.entries.delete(state.entries.keys().next().value);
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
      prune(state);
      if (op === 'clear') {
        state.entries.clear();
        return { ok: true, op, cleared: true, persisted: false, text: 'zhao_claims：当前会话登记已清空。' };
      }
      const entries = [...state.entries.values()].map(publicEntry);
      const summary = entries.length === 0
        ? 'zhao_claims：当前会话没有登记项。'
        : entries.map((entry) => `${entry.id}[${entry.status}/${entry.state}] ${entry.text}`).join('; ');
      return {
        ok: true, op, entries, persisted: false,
        text: `zhao_claims（recorded, not verified）：${clip(summary, 900)}`,
      };
    }
    const state = stateFor(session);
    if (!state) return { ok: false, error: 'ZHAO_CLAIMS_NO_SESSION', text: 'zhao_claims 需要当前会话。' };
    prune(state);
    if (op === 'mark') {
      const allowed = new Set(['id', 'text', 'status', 'source', 'supersedes']);
      for (const key of Object.keys(args)) if (!allowed.has(key)) return bad(`mark 不接受字段 ${key}。`);
      if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是 1–24 位字母/数字/下划线/连字符。');
      if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > 240) return bad('text 必须是 1–240 字符。');
      const status = args.status === undefined ? 'inference' : args.status;
      if (!STATUSES.has(status)) return bad('status 必须是 source/team/inference/unknown。');
      const source = args.source === undefined ? undefined : clip(args.source, 160);
      if (args.supersedes !== undefined && (typeof args.supersedes !== 'string' || !ID_RE.test(args.supersedes))) return bad('supersedes 必须是合法 id。');
      const entry = {
        id: args.id, text: clip(args.text, 240), status, state: 'active', at: now(),
        ...(source ? { source } : {}), ...(args.supersedes ? { supersedes: args.supersedes } : {}),
      };
      const old = find(state, args.supersedes);
      if (old) {
        old.state = 'overturned';
        old.overturnedBy = entry.id;
        old.at = now();
      }
      state.entries.delete(entry.id);
      state.entries.set(entry.id, entry);
      prune(state);
      return {
        ok: true, op, entry: publicEntry(entry), persisted: false,
        text: `zhao_claims：已登记 ${entry.id} [${entry.status}/active]。recorded, not verified。`,
      };
    }
    if (op === 'overturn') {
      const allowed = new Set(['id', 'by', 'reason']);
      for (const key of Object.keys(args)) if (!allowed.has(key)) return bad(`overturn 不接受字段 ${key}。`);
      if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是合法 id。');
      const entry = find(state, args.id);
      if (!entry) return { ok: false, error: 'ZHAO_CLAIMS_NOT_FOUND', text: `zhao_claims：未找到 ${args.id}。` };
      entry.state = 'overturned';
      entry.at = now();
      if (typeof args.by === 'string' && ID_RE.test(args.by)) entry.overturnedBy = args.by;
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
    entry.at = now();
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
    prune(state);
    if (state.entries.size === 0) return '';
    const entries = [...state.entries.values()];
    const overturned = entries.filter((entry) => entry.state === 'overturned').length;
    const parts = entries.slice(-6).map((entry) => {
      const arrow = entry.overturnedBy ? `→${entry.overturnedBy}` : '';
      return `${entry.id}[${entry.status}/${entry.state}${arrow}]`;
    });
    const line = `count=${entries.length} overturned=${overturned}`;
    return `[ANCHOR] recorded, not verified; ${line}; ${parts.join(', ')}${entries.length > 6 ? ' …' : ''}`;
  };

  return { execute, render, status: (session) => execute({ op: 'status' }, session), clear: (session) => execute({ op: 'clear' }, session) };
}

export const CLAIM_OPS = Object.freeze(['mark', 'overturn', 'resolve', 'status', 'clear']);

export const CLAIMS_DESCRIPTION = [
  '照 · 会话内主张锚点：只记录调用者显式标记的 claim/status/source/supersedes，供下一步 [ANCHOR] 提醒；不扫描正文、不验证真实性、不写盘、不跨会话。',
  'op=mark{id,text,status?,source?,supersedes?}；overturn{id,by?,reason?}；resolve{id,status,source?,note?}；status；clear。',
  'status ∈ source/team/inference/unknown；id 1–24 位字母数字/下划线/连字符；text≤240；最多 16 条、TTL 60 分钟。输出标注 recorded, not verified；旧文档的去否决横幅仍须落盘。',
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
