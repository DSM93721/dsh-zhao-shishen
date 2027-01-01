// Tree-local handoff receipts for 照识神 (v0.12.0).
//
// A receipt is an explicit, self-reported note that one member of a subagent
// tree (the lead or a descendant) publishes for the other members. The board
// is shared inside one live process, scoped by the subagent-tree root
// (`subagents.rootOf`), and rendered as the optional `[HANDOFF]` card.
//
// It records only; it never verifies the claim, never scans conversation text,
// never sends a message, never writes to disk, and vanishes with the process
// or plugin. "self-reported, not verified" is part of every rendering.
//
// 0.11.0 adds three collaboration safeguards on top of the 0.10.0 board:
//   - visibility: `independent` (default) shows the lead everything, while a
//     non-root member sees only its own receipts and the lead's; `all` keeps
//     the 0.10.0 everyone-sees-everything behaviour.
//   - per-member namespaces: a short receipt id belongs to the member that
//     posted it, so one member can never squat on or shadow another's id.
//   - advisory write-set overlaps: self-reported `files` are compared across
//     owners (normalized paths, equal or ancestor/descendant). A hit is only a
//     hint in the tool result and card; it is not a lock and never blocks.
// 0.12.0 ties receipts to the host's own subagent lifecycle: when DSH reports
// `subagent/end` for a member whose receipt still self-reports working or
// blocked, the entry carries `ended=<stopReason>` until that member posts
// again or a new `subagent/start` is observed. It is a lifecycle fact, not a
// verification or a rewrite of the self-reported state. The caller's own
// overlap count also names how many of its hits are hidden peers, so a member
// can tell a visible lead overlap from an unseen-peer signal.

export const HANDOFF_OPS = Object.freeze(['post', 'status', 'retract', 'clear']);
export const HANDOFF_VISIBILITIES = Object.freeze(['independent', 'all']);
export const HANDOFF_DEFAULTS = Object.freeze({
  ttlMs: 60 * 60 * 1000,
  maxReceipts: 24,
  maxPerOwner: 8,
  maxBoards: 64,
  maxRenderEntries: 6,
  maxChars: 640,
  visibility: 'independent',
});

const STATES = Object.freeze(['working', 'done', 'blocked', 'failed']);
const VERIFIES = Object.freeze(['pass', 'fail', 'unknown']);
const ENDED_STOP_REASONS = Object.freeze(['completed', 'aborted', 'error', 'max-tokens', 'refusal']);
const OPTIONAL_FIELDS = Object.freeze(['task', 'files', 'verify', 'next']);
const STATE_RANK = Object.freeze({ blocked: 0, failed: 1, working: 2, done: 3 });
const EXCERPT_STEPS = Object.freeze([48, 32, 24, 16]);
const ID_RE = /^[A-Za-z0-9_-]{1,24}$/;
const POST_KEYS = new Set(['id', 'state', 'summary', 'task', 'files', 'verify', 'next']);
const STATUS_MAX_FILES = 4;
const STATUS_FILE_CHARS = 48;
const STATUS_SUMMARY_CHARS = 120;
const STATUS_NEXT_CHARS = 120;
const NOTICE_MAX_GROUPS = 3;
const NOTICE_MAX_FILES = 3;
const NOTICE_FILE_CHARS = 48;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function codePoints(text) {
  return Array.from(text);
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(value, max) {
  const chars = codePoints(String(value));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

// Single-line, quote-safe form for cards and model-visible status text.
function excerpt(value, max) {
  return clip(cleanText(value).replace(/"/g, "'"), max);
}

// Last-resort bound counted in UTF-16 units; iterates code points so an astral
// character is never split into a lone surrogate.
function clipToUnits(value, max) {
  const text = String(value);
  if (text.length <= max) return text;
  if (max <= 1) return '…'.slice(0, Math.max(0, max));
  let out = '';
  for (const char of text) {
    if ((out + char + '…').length > max) break;
    out += char;
  }
  return `${out}…`;
}

function memberName(raw, fallback) {
  const cleaned = cleanText(raw).replace(/["[\];]/g, '_');
  if (!cleaned) return fallback;
  return clip(cleaned, 32);
}

function fallbackMemberName(session, isRoot) {
  if (!isRoot) return 'member';
  const header = session?.header || {};
  const subagent = header.origin === 'subagent'
    || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
  if (subagent) return 'member';
  return 'lead';
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Replace an identity only when it appears as a whole token. A short id such
// as "r" must not rewrite the "r" inside "worker".
function replaceToken(text, token, replacement) {
  if (!token) return text;
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'g');
  return text.replace(pattern, replacement);
}

// DSH's name catalog may fall back to a Session id for unnamed agents. A
// session id must never be rendered, so mask a whole-token occurrence of the
// caller's or the tree root's id before the display-name cleanup.
function maskIdentity(rawName, ownerId, rootId) {
  let out = rawName;
  if (rootId) out = replaceToken(out, rootId, 'lead');
  if (ownerId && ownerId !== rootId) out = replaceToken(out, ownerId, 'member');
  return out;
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeVisibility(value) {
  return HANDOFF_VISIBILITIES.includes(value) ? value : HANDOFF_DEFAULTS.visibility;
}

function normalizeArgs(raw) {
  if (!isObject(raw)) return { error: '输入必须是对象。' };
  for (const key of Object.keys(raw)) {
    if (key !== 'op' && key !== 'args') return { error: `未知顶层字段 ${key}；只接受 op 与 args。` };
  }
  if (!HANDOFF_OPS.includes(raw.op)) return { error: 'op 必须是 post/status/retract/clear。' };
  const args = raw.args === undefined ? {} : raw.args;
  if (!isObject(args)) return { error: 'args 必须是对象。' };
  return { op: raw.op, args };
}

function bad(text, error = 'ZHAO_HANDOFF_INVALID_INPUT') {
  return { ok: false, error, text };
}

// Resolve the shared board scope and the caller's model-facing member name.
// The root Agent id identifies the tree; names come from DSH's own subagent
// name catalog and are display-only. Session ids of members are kept internal
// and never rendered.
export function resolveHandoffMember(ctx, agent, session) {
  const ownerId = typeof agent?.id === 'string' && agent.id
    ? agent.id
    : (typeof session?.id === 'string' && session.id ? session.id : undefined);
  if (!ownerId) return undefined;
  let rootId;
  let rawName;
  try {
    const service = ctx?.get?.('subagents');
    if (service?.rootOf && agent) {
      const root = service.rootOf(agent);
      if (root && typeof root.id === 'string' && root.id) rootId = root.id;
    }
    if (service?.namesOf && agent) {
      const names = service.namesOf(agent);
      if (typeof names?.self === 'string') rawName = names.self;
    }
  } catch {
    // Missing or failing catalogs degrade to a per-agent board named lead/member.
  }
  if (!rootId) rootId = ownerId;
  const isRoot = rootId === ownerId;
  if (typeof rawName === 'string') rawName = maskIdentity(rawName, ownerId, rootId);
  return {
    scope: rootId,
    ownerId,
    name: memberName(rawName, fallbackMemberName(session, isRoot)),
    isRoot,
  };
}

// ---------------------------------------------------------------------------
// Advisory write-set comparison (self-reported `files` only; never disk I/O).
// ---------------------------------------------------------------------------

// Canonical comparison key: unify separators, collapse duplicate slashes,
// drop leading "./" and trailing "/", compare case-insensitively. Lowercasing
// everywhere is deliberately conservative: on a case-sensitive filesystem a
// hit may be a false positive, which is acceptable for a non-blocking hint.
function pathKey(raw) {
  let text = String(raw).replace(/\\/g, '/').replace(/\/+/g, '/');
  text = text.replace(/\/\.(?=\/|$)/g, '');
  while (text.startsWith('./')) text = text.slice(2);
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  if (!text || text === '/' || text === '.') text = '.';
  return text.toLowerCase();
}

function pathsOverlap(a, b) {
  if (a === b) return true;
  if (a === '.' || b === '.') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function receiptKeys(receipt) {
  if (Array.isArray(receipt._fileKeys)) return receipt._fileKeys;
  if (!Array.isArray(receipt.files)) return [];
  const seen = new Set();
  const keys = [];
  for (const file of receipt.files) {
    const key = pathKey(file);
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  return keys;
}

// Other-owner receipts whose self-reported files overlap this receipt's.
// `include(other)` decides whether a hit may be disclosed in detail. Hidden
// hits are only counted: under independent-first visibility a non-root member
// must not learn a hidden peer's id, display name or probed file relation.
// Returns {visible: [{id, owner, files}], hidden, total}; `files` are the
// caller receipt's canonical keys that hit.
function overlapsFor(board, ownKey, receipt, include = () => true) {
  const mine = receiptKeys(receipt);
  const visible = [];
  let hidden = 0;
  if (mine.length === 0) return { visible, hidden, total: 0 };
  for (const [key, other] of board.receipts) {
    if (key === ownKey || other.ownerId === receipt.ownerId) continue;
    const theirs = receiptKeys(other);
    if (theirs.length === 0) continue;
    const shared = mine.filter((candidate) => theirs.some((target) => pathsOverlap(candidate, target)));
    if (shared.length === 0) continue;
    if (include(other)) visible.push({ id: other.id, owner: other.owner, files: shared });
    else hidden += 1;
  }
  visible.sort((a, b) => a.id.localeCompare(b.id) || a.owner.localeCompare(b.owner));
  return { visible, hidden, total: visible.length + hidden };
}

function overlapNotice(overlaps, hiddenCount = 0) {
  const total = overlaps.length + hiddenCount;
  if (total === 0) return '';
  const caution = '。这只是基于自报 files 的提示，不是锁，不阻断写入。';
  if (overlaps.length === 0) {
    return ` 注意：你自报的 files 与 ${hiddenCount} 条当前不可见的其他成员回执重叠（只报数量，不列 id、名称或路径）${caution}`;
  }
  const groups = overlaps.slice(0, NOTICE_MAX_GROUPS).map((item) => {
    const shown = item.files.slice(0, NOTICE_MAX_FILES).map((file) => excerpt(file, NOTICE_FILE_CHARS));
    const more = item.files.length > NOTICE_MAX_FILES ? `,+${item.files.length - NOTICE_MAX_FILES}` : '';
    return `${item.id}[${item.owner}]：${shown.join('、')}${more}`;
  });
  let detail = groups.join('；');
  if (overlaps.length > NOTICE_MAX_GROUPS) detail += `；另 ${overlaps.length - NOTICE_MAX_GROUPS} 条`;
  if (hiddenCount > 0) detail += `；另有 ${hiddenCount} 条当前不可见的其他成员回执重叠（只报数量）`;
  return ` 注意：你自报的 files 与 ${total} 条其他成员回执重叠（${detail}）${caution}`;
}

function evictedNotice(evicted, hiddenCount = 0) {
  const total = evicted.length + hiddenCount;
  if (total === 0) return '';
  if (evicted.length === 0) {
    return ` 因上限淘汰了 ${hiddenCount} 条当前不可见的其他成员回执（只报数量，不列 id 或名称）。`;
  }
  const shown = evicted.slice(0, NOTICE_MAX_GROUPS).map((item) => `${item.id}[${item.owner}]`);
  let detail = `${shown.join('、')}${evicted.length > NOTICE_MAX_GROUPS ? ` 等 ${evicted.length} 条` : ''}`;
  if (hiddenCount > 0) detail += `；另有 ${hiddenCount} 条当前不可见，只报数量`;
  return ` 因上限淘汰了 ${total} 条最久未更新的回执（${detail}）。`;
}

// ---------------------------------------------------------------------------
// Public views
// ---------------------------------------------------------------------------

// DSH's lifecycle signal only annotates receipts that still claim to be in a
// non-terminal state. A terminal done/failed receipt is not marked; the raw
// `ended` field stays internal and disappears on that member's next post.
function endedMarker(receipt) {
  if (receipt.state !== 'working' && receipt.state !== 'blocked') return undefined;
  return ENDED_STOP_REASONS.includes(receipt.ended) ? receipt.ended : undefined;
}

function publicEntry(receipt, nowMs, ttlMs, overlapCount = 0, hiddenOverlapCount = 0) {
  const entry = {
    id: receipt.id,
    state: receipt.state,
    summary: receipt.summary,
    owner: receipt.owner,
    ageMs: Math.max(0, nowMs - receipt.at),
    expiresInMs: Math.max(0, ttlMs - (nowMs - receipt.at)),
  };
  if (receipt.task !== undefined) entry.task = receipt.task;
  if (receipt.files !== undefined) entry.files = [...receipt.files];
  if (receipt.verify !== undefined) entry.verify = receipt.verify;
  const ended = endedMarker(receipt);
  if (ended !== undefined) entry.ended = ended;
  if (receipt.next !== undefined) entry.next = receipt.next;
  if (overlapCount > 0) {
    entry.overlap = overlapCount;
    if (hiddenOverlapCount > 0) entry.overlapHidden = hiddenOverlapCount;
  }
  return entry;
}

function formatCardEntry(receipt, maxExcerpt, overlapCount = 0, hiddenOverlapCount = 0) {
  let line = `${receipt.id}[${receipt.state}/${receipt.owner}] "${excerpt(receipt.summary, maxExcerpt)}"`;
  if (receipt.verify !== undefined) line += ` verify=${receipt.verify}`;
  const ended = endedMarker(receipt);
  if (ended !== undefined) line += ` ended=${ended}`;
  if (overlapCount > 0) {
    line += ` overlap=${overlapCount}`;
    if (hiddenOverlapCount > 0) line += `(hidden=${hiddenOverlapCount})`;
  }
  return line;
}

function formatStatusEntry(receipt, overlapCount = 0, hiddenOverlapCount = 0) {
  let line = `${receipt.id}[${receipt.state}/${receipt.owner}] "${excerpt(receipt.summary, STATUS_SUMMARY_CHARS)}"`;
  if (receipt.task !== undefined) line += ` task="${excerpt(receipt.task, 48)}"`;
  if (receipt.verify !== undefined) line += ` verify=${receipt.verify}`;
  const ended = endedMarker(receipt);
  if (ended !== undefined) line += ` ended=${ended}`;
  if (receipt.files !== undefined) {
    const shown = receipt.files.slice(0, STATUS_MAX_FILES).map((file) => excerpt(file, STATUS_FILE_CHARS));
    const more = receipt.files.length > STATUS_MAX_FILES ? `,+${receipt.files.length - STATUS_MAX_FILES}` : '';
    line += ` files=${receipt.files.length}[${shown.join(', ')}${more}]`;
  }
  if (overlapCount > 0) {
    line += ` overlap=${overlapCount}`;
    if (hiddenOverlapCount > 0) line += `(hidden=${hiddenOverlapCount})`;
  }
  if (receipt.next !== undefined) line += ` next="${excerpt(receipt.next, STATUS_NEXT_CHARS)}"`;
  return line;
}

export function createHandoffBoard(options = {}) {
  const ctx = options.ctx;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : HANDOFF_DEFAULTS.ttlMs;
  const maxReceipts = positiveInt(options.maxReceipts, HANDOFF_DEFAULTS.maxReceipts);
  const maxPerOwner = positiveInt(options.maxPerOwner, HANDOFF_DEFAULTS.maxPerOwner);
  const maxBoards = positiveInt(options.maxBoards, HANDOFF_DEFAULTS.maxBoards);
  const maxRenderEntries = positiveInt(options.maxRenderEntries, HANDOFF_DEFAULTS.maxRenderEntries);
  const maxChars = positiveInt(options.maxChars, HANDOFF_DEFAULTS.maxChars);
  const visibility = normalizeVisibility(options.visibility);
  // scope (root Agent id) -> { receipts: Map<storageKey, receipt>, seq, touchedAt }
  // storageKey = `${ownerId}\u0000${id}`: short ids are namespaced per member.
  const boards = new Map();

  function receiptKey(ownerId, id) {
    return `${ownerId}\u0000${id}`;
  }

  function canSee(member, receipt) {
    if (visibility === 'all' || member.isRoot) return true;
    return receipt.ownerId === member.ownerId || receipt.ownerId === member.scope;
  }

  function visibleCount(board, member) {
    if (!board) return 0;
    let count = 0;
    for (const receipt of board.receipts.values()) {
      if (canSee(member, receipt)) count += 1;
    }
    return count;
  }

  function prune(board, nowMs) {
    let changed = false;
    for (const [key, receipt] of board.receipts) {
      if (nowMs - receipt.at > ttlMs) {
        board.receipts.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  // Fetch a live board; expired receipts are dropped lazily and an empty board
  // is forgotten. Access order doubles as the bounded LRU for idle boards.
  function liveBoard(scope, nowMs, create = false) {
    let board = boards.get(scope);
    if (!board) {
      if (!create) return undefined;
      board = { receipts: new Map(), seq: 0, touchedAt: nowMs };
      boards.set(scope, board);
      while (boards.size > maxBoards) {
        const oldest = boards.keys().next().value;
        boards.delete(oldest);
      }
      return board;
    }
    boards.delete(scope);
    boards.set(scope, board);
    board.touchedAt = nowMs;
    prune(board, nowMs);
    if (board.receipts.size === 0) {
      boards.delete(scope);
      return create ? liveBoard(scope, nowMs, true) : undefined;
    }
    return board;
  }

  function memberFor(agent) {
    const session = agent?.session;
    if (!session) return undefined;
    return resolveHandoffMember(ctx, agent, session);
  }

  // Evict in stages, never evicting the receipt just posted:
  //   1. the poster's own oldest receipts beyond the per-member quota;
  //   2. if adding the receipt still exceeds the board cap, the poster's own
  //      oldest other receipts first (so an established member recycles its
  //      own history before touching peers);
  //   3. only then the globally oldest remaining receipt.
  // A member's very first receipt on an already-full board can therefore
  // still push out one oldest receipt owned by someone else; that pressure is
  // inherent to a hard 24-receipt cap and is reported as a count only when the
  // evicted receipt is hidden from the poster.
  // Returns [{id, owner, ownerId}] for internal visibility filtering.
  function evictOverflow(board, ownerId, newKey) {
    const evicted = [];
    const olderOwn = [];
    for (const [key, receipt] of board.receipts) {
      if (key !== newKey && receipt.ownerId === ownerId) olderOwn.push({ key, receipt });
    }
    olderOwn.sort((a, b) => (a.receipt.at - b.receipt.at) || (a.receipt.seq - b.receipt.seq));
    let ownCount = olderOwn.length + 1;
    while (ownCount > maxPerOwner && olderOwn.length > 0) {
      const victim = olderOwn.shift();
      board.receipts.delete(victim.key);
      ownCount -= 1;
      evicted.push({ id: victim.receipt.id, owner: victim.receipt.owner, ownerId: victim.receipt.ownerId });
    }
    while (board.receipts.size > maxReceipts) {
      let victim;
      if (olderOwn.length > 0) {
        victim = olderOwn.shift();
      } else {
        let oldest;
        for (const [key, receipt] of board.receipts) {
          if (key === newKey) continue;
          if (!oldest || receipt.at < oldest.receipt.at || (receipt.at === oldest.receipt.at && receipt.seq < oldest.receipt.seq)) {
            oldest = { key, receipt };
          }
        }
        victim = oldest;
      }
      if (!victim) break;
      board.receipts.delete(victim.key);
      evicted.push({ id: victim.receipt.id, owner: victim.receipt.owner, ownerId: victim.receipt.ownerId });
    }
    return evicted;
  }

  function post(args, member, nowMs) {
    for (const key of Object.keys(args)) {
      if (!POST_KEYS.has(key)) return bad(`未知字段 ${key}；post 只接受 id/state/summary/task/files/verify/next。`);
    }
    if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是 1–24 位字母、数字、下划线或连字符。');
    if (typeof args.state !== 'string' || !STATES.includes(args.state)) return bad('state 必须是 working/done/blocked/failed。');
    if (typeof args.summary !== 'string') return bad('summary 必须是字符串。');
    const summary = cleanText(args.summary);
    if (summary.length === 0) return bad('summary 不能为空。');
    if (codePoints(summary).length > 200) return bad('summary 最多 200 个 Unicode 码点。');

    // Optional fields are merged on update: omitted keeps the stored value,
    // explicit null clears it, a value replaces it. On a new receipt null or
    // omitted simply means the field is absent.
    let task; let taskGiven = false; let taskClear = false;
    if (args.task !== undefined) {
      taskGiven = true;
      if (args.task === null) taskClear = true;
      else {
        if (typeof args.task !== 'string') return bad('task 必须是字符串或 null。');
        task = cleanText(args.task);
        if (task.length === 0 || codePoints(task).length > 48) return bad('task 必须是 1–48 个 Unicode 码点的非空文本。');
      }
    }
    let files; let filesGiven = false; let filesClear = false;
    if (args.files !== undefined) {
      filesGiven = true;
      if (args.files === null) filesClear = true;
      else {
        if (!Array.isArray(args.files) || args.files.length < 1 || args.files.length > 16) return bad('files 必须是 1–16 个字符串的数组或 null。');
        files = [];
        for (const item of args.files) {
          if (typeof item !== 'string') return bad('files 的每一项必须是字符串。');
          const cleaned = cleanText(item);
          if (cleaned.length === 0 || codePoints(cleaned).length > 120) return bad('files 的每一项必须是 1–120 个 Unicode 码点的非空文本。');
          files.push(cleaned);
        }
      }
    }
    let verify; let verifyGiven = false; let verifyClear = false;
    if (args.verify !== undefined) {
      verifyGiven = true;
      if (args.verify === null) verifyClear = true;
      else if (typeof args.verify !== 'string' || !VERIFIES.includes(args.verify)) {
        return bad('verify 只能是 pass/fail/unknown（自报），或 null 清除。');
      } else verify = args.verify;
    }
    let next; let nextGiven = false; let nextClear = false;
    if (args.next !== undefined) {
      nextGiven = true;
      if (args.next === null) nextClear = true;
      else {
        if (typeof args.next !== 'string') return bad('next 必须是字符串或 null。');
        next = cleanText(args.next);
        if (next.length === 0 || codePoints(next).length > 160) return bad('next 必须是 1–160 个 Unicode 码点的非空文本。');
      }
    }

    const board = liveBoard(member.scope, nowMs, true);
    const key = receiptKey(member.ownerId, args.id);
    const existing = board.receipts.get(key);
    const receipt = {
      id: args.id,
      ownerId: member.ownerId,
      owner: member.name,
      state: args.state,
      summary,
      at: nowMs,
      seq: board.seq + 1,
    };
    if (existing) {
      for (const field of OPTIONAL_FIELDS) {
        if (existing[field] !== undefined) receipt[field] = field === 'files' ? [...existing.files] : existing[field];
      }
    }
    if (taskGiven) {
      if (taskClear) delete receipt.task; else receipt.task = task;
    }
    if (filesGiven) {
      if (filesClear) delete receipt.files; else receipt.files = files;
    }
    if (verifyGiven) {
      if (verifyClear) delete receipt.verify; else receipt.verify = verify;
    }
    if (nextGiven) {
      if (nextClear) delete receipt.next; else receipt.next = next;
    }
    if (receipt.files !== undefined) receipt._fileKeys = receiptKeys({ files: receipt.files });
    board.seq += 1;
    board.receipts.delete(key);
    board.receipts.set(key, receipt);
    const evictedAll = evictOverflow(board, member.ownerId, key);
    const evicted = evictedAll.filter((item) => canSee(member, item)).map((item) => ({ id: item.id, owner: item.owner }));
    const hiddenEvictedCount = evictedAll.length - evicted.length;
    const scan = overlapsFor(board, key, receipt, (other) => canSee(member, other));
    const count = visibleCount(board, member);
    const text = `zhao_handoff：已${existing ? '更新' : '登记'}回执 ${receipt.id}[${receipt.state}]（${member.name}；self-reported, not verified）。对你可见 ${count} 条。${overlapNotice(scan.visible, scan.hidden)}${evictedNotice(evicted, hiddenEvictedCount)}`;
    return {
      ok: true,
      op: 'post',
      recorded: true,
      verified: false,
      persisted: false,
      id: receipt.id,
      state: receipt.state,
      count,
      entry: publicEntry(receipt, nowMs, ttlMs, scan.total, scan.hidden),
      overlaps: scan.visible,
      hiddenOverlapCount: scan.hidden,
      evicted,
      hiddenEvictedCount,
      text,
    };
  }

  function status(args, member, nowMs) {
    for (const key of Object.keys(args)) {
      if (key !== 'id') return bad(`未知字段 ${key}；status 只接受可选 id。`);
    }
    if (args.id !== undefined && (typeof args.id !== 'string' || !ID_RE.test(args.id))) return bad('id 必须是 1–24 位字母、数字、下划线或连字符。');
    const board = liveBoard(member.scope, nowMs, false);
    const visible = board
      ? [...board.receipts.entries()].filter(([, receipt]) => canSee(member, receipt))
      : [];
    const count = visible.length;
    let chosen = [...visible].sort((a, b) => b[1].seq - a[1].seq);
    if (args.id !== undefined) {
      chosen = chosen.filter(([, receipt]) => receipt.id === args.id);
      if (chosen.length === 0) return bad(`回执 ${args.id} 不在当前树对你可见的看板上（可能从未登记、已过期，或不在你的可见范围）。`, 'ZHAO_HANDOFF_NOT_FOUND');
    }
    // Recompute with this viewer's visibility so a member's own receipt can
    // say how many of its overlap hits are hidden peers. For the lead's or
    // `all`-visible rows no explicit hidden breakdown is attached. The plain
    // overlap=N on any visible row still includes hidden hits (the 0.11
    // signal), so subtracting visible hits from it can reveal the hidden
    // count; (hidden=H) only adds an explicit split for the caller's own rows.
    const detailed = chosen.map(([key, receipt]) => {
      const scan = overlapsFor(board, key, receipt, (other) => canSee(member, other));
      const hidden = receipt.ownerId === member.ownerId ? scan.hidden : 0;
      return { receipt, overlap: scan.total, hidden };
    });
    const entries = detailed.map(({ receipt, overlap, hidden }) => publicEntry(receipt, nowMs, ttlMs, overlap, hidden));
    const lines = ['zhao_handoff（self-reported, not verified）'];
    if (entries.length === 0) lines.push('当前树对你可见的看板为空。');
    else {
      lines[0] += `：${entries.length} 条（对你可见 ${count} 条）`;
      for (const { receipt, overlap, hidden } of detailed) lines.push(`- ${formatStatusEntry(receipt, overlap, hidden)}`);
    }
    return {
      ok: true,
      op: 'status',
      recorded: true,
      verified: false,
      persisted: false,
      count,
      entries,
      text: lines.join('\n'),
    };
  }

  function retract(args, member, nowMs) {
    for (const key of Object.keys(args)) {
      if (key !== 'id') return bad(`未知字段 ${key}；retract 只接受 id。`);
    }
    if (typeof args.id !== 'string' || !ID_RE.test(args.id)) return bad('id 必须是 1–24 位字母、数字、下划线或连字符。');
    const board = liveBoard(member.scope, nowMs, false);
    const key = receiptKey(member.ownerId, args.id);
    const receipt = board?.receipts.get(key);
    if (!receipt) return bad(`回执 ${args.id} 不在当前树对你可见的看板上（可能从未登记、已过期，或不在你的可见范围）。`, 'ZHAO_HANDOFF_NOT_FOUND');
    board.receipts.delete(key);
    if (board.receipts.size === 0) boards.delete(member.scope);
    const count = boards.has(member.scope) ? visibleCount(board, member) : 0;
    return {
      ok: true,
      op: 'retract',
      removed: 1,
      persisted: false,
      id: args.id,
      count,
      text: `zhao_handoff：已撤回回执 ${args.id}；对你可见剩余 ${count} 条。`,
    };
  }

  function clear(args, member, nowMs) {
    for (const key of Object.keys(args)) {
      if (key !== 'all') return bad(`未知字段 ${key}；clear 只接受可选 all。`);
    }
    if (args.all !== undefined && typeof args.all !== 'boolean') return bad('all 必须是布尔值。');
    if (args.all === true && !member.isRoot) return bad('只有树根（lead）可以 clear all；成员可以撤回自己的回执或逐条 retract。', 'ZHAO_HANDOFF_NOT_ROOT');
    const board = liveBoard(member.scope, nowMs, false);
    let removed = 0;
    if (board) {
      if (args.all === true) {
        removed = board.receipts.size;
        boards.delete(member.scope);
      } else {
        for (const [key, receipt] of [...board.receipts.entries()]) {
          if (receipt.ownerId === member.ownerId) {
            board.receipts.delete(key);
            removed += 1;
          }
        }
        if (board.receipts.size === 0) boards.delete(member.scope);
      }
    }
    const count = board && boards.has(member.scope) ? visibleCount(board, member) : 0;
    // A zero-removal answer is identical whether the board is empty or only
    // holds receipts hidden from this caller: clear must not become an
    // existence oracle for hidden peers.
    if (removed === 0) {
      return { ok: true, op: 'clear', removed: 0, persisted: false, count, text: `zhao_handoff：没有你可清除的回执；对你可见剩余 ${count} 条。` };
    }
    return {
      ok: true,
      op: 'clear',
      removed,
      persisted: false,
      count,
      text: `zhao_handoff：已清除 ${removed} 条回执；对你可见剩余 ${count} 条。`,
    };
  }

  function execute(raw, agent) {
    const parsed = normalizeArgs(raw);
    if (parsed.error) return bad(parsed.error);
    const member = memberFor(agent);
    if (!member) return bad('zhao_handoff 需要当前代理会话。', 'ZHAO_HANDOFF_NO_SESSION');
    const nowMs = now();
    try {
      if (parsed.op === 'post') return post(parsed.args, member, nowMs);
      if (parsed.op === 'status') return status(parsed.args, member, nowMs);
      if (parsed.op === 'retract') return retract(parsed.args, member, nowMs);
      return clear(parsed.args, member, nowMs);
    } catch (error) {
      return bad(`zhao_handoff 执行失败：${clip(cleanText(error?.message || error), 120)}`, 'ZHAO_HANDOFF_FAILED');
    }
  }

  // Optional `[HANDOFF]` card. Silent when the viewer has no visible receipt.
  // Never refreshes receipt TTLs; reads are only LRU touches of the board.
  //
  // Filling order: first keep as many of the top-priority entries as possible
  // by shrinking excerpts (48 -> 32 -> 24 -> 16 code points); only when even
  // the shortest excerpt cannot fit that many entries drop the lowest-priority
  // tail entry and retry. So six medium receipts stay visible at 640 chars
  // instead of silently losing one to keep longer excerpts.
  function render(session) {
    try {
      if (!session || typeof session.id !== 'string') return '';
      let agent;
      try {
        agent = ctx?.get?.('agents')?.get?.(session.id);
      } catch {
        agent = undefined;
      }
      if (!agent) {
        try {
          agent = ctx?.agents?.get?.(session.id);
        } catch {
          agent = undefined;
        }
      }
      const member = resolveHandoffMember(ctx, agent, session);
      if (!member) return '';
      const nowMs = now();
      const board = liveBoard(member.scope, nowMs, false);
      if (!board) return '';
      const rows = [...board.receipts.entries()]
        .filter(([, receipt]) => canSee(member, receipt))
        .map(([key, receipt]) => ({ key, receipt }));
      if (rows.length === 0) return '';
      const counts = { working: 0, done: 0, blocked: 0, failed: 0 };
      const owners = new Set();
      for (const { receipt } of rows) {
        counts[receipt.state] += 1;
        owners.add(receipt.ownerId);
      }
      const header = `[HANDOFF] self-reported, not verified; count=${rows.length} members=${owners.size} working=${counts.working} done=${counts.done} blocked=${counts.blocked} failed=${counts.failed};`;
      const ordered = [...rows].sort((a, b) => (STATE_RANK[a.receipt.state] - STATE_RANK[b.receipt.state]) || (b.receipt.seq - a.receipt.seq));
      const selected = ordered.slice(0, maxRenderEntries);
      const overlapByKey = new Map(rows.map((row) => {
        const scan = overlapsFor(board, row.key, row.receipt, (other) => canSee(member, other));
        // Hidden breakdown only on the caller's own receipts, never on the
        // lead's receipts or on other visible rows.
        const hidden = row.receipt.ownerId === member.ownerId ? scan.hidden : 0;
        return [row.key, { total: scan.total, hidden }];
      }));
      for (let take = selected.length; take >= 0; take -= 1) {
        for (const step of EXCERPT_STEPS) {
          const parts = selected.slice(0, take).map((row) => {
            const hit = overlapByKey.get(row.key);
            return formatCardEntry(row.receipt, step, hit.total, hit.hidden);
          });
          const omitted = rows.length > take;
          let line = header;
          if (parts.length > 0) line += ` ${parts.join('; ')}`;
          if (omitted) line += parts.length > 0 ? '; …' : ' …';
          if (line.length <= maxChars) return line;
          if (take === 0) break;
        }
      }
      return clipToUnits(header, maxChars);
    } catch {
      return '';
    }
  }

  function runOwnerId(info) {
    return isObject(info) && typeof info.id === 'string' && info.id ? info.id : undefined;
  }

  // Host lifecycle observations (DSH `subagent/start`). A member that starts
  // a new run is active again, so any stale-run marker on its receipts is
  // removed. Pure annotation: nothing is deleted or reordered.
  function noteRunStarted(info) {
    const ownerId = runOwnerId(info);
    if (!ownerId) return 0;
    let cleared = 0;
    for (const [scope, board] of boards) {
      for (const receipt of board.receipts.values()) {
        if (receipt.ownerId === scope) continue;
        if (receipt.ownerId === ownerId && receipt.ended !== undefined) {
          delete receipt.ended;
          cleared += 1;
        }
      }
    }
    return cleared;
  }

  // Host lifecycle observation (DSH `subagent/end`): the child's run settled
  // with a stopReason. Only receipts that still self-report working/blocked
  // are annotated, because only those can look "still active" when the run is
  // over. The self-reported state, summary, files and ordering are untouched;
  // the marker disappears on that member's next successful post or start.
  function noteRunEnded(info) {
    const ownerId = runOwnerId(info);
    const reason = isObject(info) ? info.stopReason : undefined;
    if (!ownerId || typeof reason !== 'string' || !ENDED_STOP_REASONS.includes(reason)) return 0;
    let marked = 0;
    for (const [scope, board] of boards) {
      for (const receipt of board.receipts.values()) {
        if (receipt.ownerId !== ownerId) continue;
        if (receipt.ownerId === scope) continue;
        if (receipt.state !== 'working' && receipt.state !== 'blocked') continue;
        receipt.ended = reason;
        marked += 1;
      }
    }
    return marked;
  }

  // Root session disposal drops its whole board. Child receipts are kept until
  // TTL even if the child session is disposed: a finished child's handoff is
  // exactly what the lead still needs to read.
  function forget(sessionOrId) {
    const id = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id;
    if (typeof id === 'string' && boards.has(id)) boards.delete(id);
  }

  function dispose() {
    boards.clear();
  }

  return { execute, render, forget, dispose, noteRunStarted, noteRunEnded };
}

export const HANDOFF_DESCRIPTION = [
  '照 · 交接单（zhao_handoff）：同一子代理树里的成员（lead 与各子代理）共享的会话内回执板。post 登记或更新自己的回执（id、state、summary，可选 task/files/verify/next）；status 查看对你可见的本树回执（含自报 files 与重叠提示）；retract 撤回自己的回执；clear 清除自己的回执（树根可 clear all）。',
  '回执是成员显式自报的文字，恒标 self-reported, not verified：不验证内容、不扫描正文、不替谁发消息、不派活、不阻断。自报 files 只用于只读的写集重叠提示（规范化路径相同或目录包含；不是锁，不检查磁盘），绝不阻止或回滚写入。post 返回的 overlaps 只详列对你可见的其他成员回执；命中的不可见同伴只计入 hiddenOverlapCount，文本也只报数量，不列其 id、名称或路径。调用者自己的回执存在隐藏命中时，entry/entries 另带 overlapHidden，卡片与 status 的 overlap=N 后追加 (hidden=H)；树根的条目与其他可见条目不做这种拆分。',
  '更新是合并语义：再次 post 同一 id 时，未给的可选字段保留原值，给 null 才清除该字段，给了值就替换。id 是每个成员自己的命名空间：不同成员可以用同一个短 id，互不覆盖、互不抢占。每成员默认最多 8 条，超出先淘汰自己的最旧回执；加入后若仍超过每树 24 条上限，优先淘汰自己的最旧其他回执，没有自己的可淘汰时才全局淘汰最久未更新的一条（evicted 只详列对你可见的，不可见的计入 hiddenEvictedCount）。',
  '可见性由插件配置 handoff.visibility 决定，默认 independent（独立先行）：树根看到全部；非根成员只看到自己的回执与树根的回执，看不到同伴的摘要；设为 all 时同树全体互相可见（0.10.0 旧行为）。有回执时成员每步看到至多 6 条的有界 [HANDOFF] 卡片（优先 blocked/failed/working，其次 done，各按最近更新）；超限先缩短摘录，仍放不下再丢低优先级条目。0.11.0 起，可见条目的 overlap=N 都是含隐藏同伴的总数；0.12.0 起只有调用者自己的回执另附 overlapHidden 与 (hidden=H) 显式拆分，树根与 all 视角不拆分，但总数仍可减去可见命中推算隐藏条数（逐路径提交可探测隐藏同伴自报路径的成员关系与条数，不要当作保密）。0.12.0 还接上 DSH 宿主生命周期：若 subagent/end 报告某成员这一轮子代理运行已结束（当前已知 stopReason 为 completed/aborted/error/max-tokens/refusal；接口可扩展，未知值忽略不标），而该成员的回执仍自报 working 或 blocked，该条追加 ended=<stopReason>（status 文本与结构化 entry/entries.ended 同）：这是宿主生命周期事实，不是对回执的验证或成功判定，也不改自报 state/summary/files、计数或排序。该条在成员下次成功 post 更新同一条时去标；该成员所有旧回执上的标记在新的 subagent/start 时统一清除；done/failed 不标。无 subagents 服务而退化为每代理自己的板时，各代理都是板根，不标注。',
  '看板按子代理树根隔离（subagents.rootOf；无该服务时退化为每个代理自己的板），只在当前进程内存：默认每条 TTL 60 分钟（仅重新 post 续期，读取与渲染不续期）、每树最多 24 条（超出淘汰最久未更新）、最多保留 64 个活跃树板（LRU）。不落盘、不跨会话、重启或插件卸载即散。',
].join('\n');

export const HANDOFF_PARAMETERS = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...HANDOFF_OPS], description: 'post 登记或更新自己的回执；status 查看对你可见的本树看板；retract 撤回自己的回执；clear 清除自己的回执（树根可 all）。' },
    args: { type: 'object', description: '该 op 的参数对象：post{id,state,summary,task?,files?,verify?,next?}（可选的 task/files/verify/next 更新时省略即保留原值，传 null 清除）；status{id?}（同名 id 可能来自不同成员，返回全部可见匹配）；retract{id}（只撤回自己的该 id）；clear{all?}。', additionalProperties: true },
  },
  required: ['op'],
  additionalProperties: false,
};
