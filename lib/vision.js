// Short-term visual memory for Zhao Shishen ("watching").
//
// The session log and DSH's immutable attachment store remain the source of
// truth. This module keeps only a bounded, in-memory, time-ordered index of
// recent image attachment references per session. It never copies image bytes
// to disk and never deletes DSH-owned attachments. Expired entries are dropped
// from the index (TTL, frame count and byte-budget eviction), so the short-term
// visual reel costs no additional disk space and older frames stop being
// visible through `zhao_watch`.
import { randomUUID } from 'node:crypto';
import { presetMatches } from './preset.js';

export const VISION_OP_NAMES = Object.freeze(['map', 'status', 'watch', 'clear']);

export const VISION_DEFAULTS = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
  ttlMs: 300_000,
  maxFrames: 12,
  maxBytes: 24 * 1024 * 1024,
  maxFramesPerResult: 4,
  maxSessions: 32,
  backfillEvents: 300,
  autoInject: true,
  autoInjectFrames: 2,
  autoInjectCooldownMs: 30_000,
});

export const VISION_MAX_WATCH_FRAMES = 6;

const VISION_CONFIG_KEYS = Object.freeze([
  'enabled',
  'presets',
  'includeSubagents',
  'ttlMs',
  'maxFrames',
  'maxBytes',
  'maxFramesPerResult',
  'maxSessions',
  'backfillEvents',
  'autoInject',
  'autoInjectFrames',
  'autoInjectCooldownMs',
]);

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IGNORED_TOOLS = new Set(['zhao_watch']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIntegerInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function isSubagent(session) {
  const header = session?.header || {};
  return header.origin === 'subagent'
    || (Number.isFinite(header.delegationDepth) && header.delegationDepth > 0);
}

function matchesPreset(session, presets, resolvePreset) {
  return presetMatches(session, presets, resolvePreset);
}

export function normalizeVisionConfig(raw = {}) {
  if (!isObject(raw)) throw new TypeError('zhao_watch: config must be an object');
  const allowed = new Set(VISION_CONFIG_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new TypeError(`zhao_watch: unknown config key ${key}`);
  }
  const enabled = raw.enabled === undefined ? VISION_DEFAULTS.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao_watch: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao_watch: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = raw.includeSubagents === undefined
    ? VISION_DEFAULTS.includeSubagents
    : raw.includeSubagents;
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao_watch: includeSubagents must be boolean or "perception"');
  }
  const ttlMs = raw.ttlMs === undefined ? VISION_DEFAULTS.ttlMs : raw.ttlMs;
  if (!isIntegerInRange(ttlMs, 5_000, 3_600_000)) {
    throw new TypeError('zhao_watch: ttlMs must be an integer from 5000 to 3600000');
  }
  const maxFrames = raw.maxFrames === undefined ? VISION_DEFAULTS.maxFrames : raw.maxFrames;
  if (!isIntegerInRange(maxFrames, 1, 64)) {
    throw new TypeError('zhao_watch: maxFrames must be an integer from 1 to 64');
  }
  const maxBytes = raw.maxBytes === undefined ? VISION_DEFAULTS.maxBytes : raw.maxBytes;
  if (!isIntegerInRange(maxBytes, 1_048_576, 268_435_456)) {
    throw new TypeError('zhao_watch: maxBytes must be an integer from 1048576 to 268435456');
  }
  const maxFramesPerResult = raw.maxFramesPerResult === undefined
    ? VISION_DEFAULTS.maxFramesPerResult
    : raw.maxFramesPerResult;
  if (!isIntegerInRange(maxFramesPerResult, 1, 8)) {
    throw new TypeError('zhao_watch: maxFramesPerResult must be an integer from 1 to 8');
  }
  const maxSessions = raw.maxSessions === undefined ? VISION_DEFAULTS.maxSessions : raw.maxSessions;
  if (!isIntegerInRange(maxSessions, 1, 256)) {
    throw new TypeError('zhao_watch: maxSessions must be an integer from 1 to 256');
  }
  const backfillEvents = raw.backfillEvents === undefined
    ? VISION_DEFAULTS.backfillEvents
    : raw.backfillEvents;
  if (!isIntegerInRange(backfillEvents, 0, 500)) {
    throw new TypeError('zhao_watch: backfillEvents must be an integer from 0 to 500');
  }
  const autoInject = raw.autoInject === undefined ? VISION_DEFAULTS.autoInject : raw.autoInject;
  if (typeof autoInject !== 'boolean') throw new TypeError('zhao_watch: autoInject must be boolean');
  const autoInjectFrames = raw.autoInjectFrames === undefined
    ? VISION_DEFAULTS.autoInjectFrames
    : raw.autoInjectFrames;
  if (!isIntegerInRange(autoInjectFrames, 1, 2)) {
    throw new TypeError('zhao_watch: autoInjectFrames must be an integer from 1 to 2');
  }
  const autoInjectCooldownMs = raw.autoInjectCooldownMs === undefined
    ? VISION_DEFAULTS.autoInjectCooldownMs
    : raw.autoInjectCooldownMs;
  if (!isIntegerInRange(autoInjectCooldownMs, 0, 600_000)) {
    throw new TypeError('zhao_watch: autoInjectCooldownMs must be an integer from 0 to 600000');
  }
  return {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
    ttlMs,
    maxFrames,
    maxBytes,
    maxFramesPerResult,
    maxSessions,
    backfillEvents,
    autoInject,
    autoInjectFrames,
    autoInjectCooldownMs,
  };
}

function sanitizeAttachment(value) {
  if (!isObject(value)) return undefined;
  const { attachmentId, mediaType, bytes, width, height } = value;
  if (typeof attachmentId !== 'string' || attachmentId.length === 0 || attachmentId.length > 256) return undefined;
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) return undefined;
  if (!Number.isInteger(bytes) || bytes < 0 || bytes > 268_435_456) return undefined;
  if (!Number.isInteger(width) || width < 1 || width > 100_000) return undefined;
  if (!Number.isInteger(height) || height < 1 || height > 100_000) return undefined;
  const attachment = { attachmentId, mediaType, bytes, width, height };
  if (isObject(value.coordinateSpace)
    && Number.isInteger(value.coordinateSpace.width) && value.coordinateSpace.width >= 1
    && Number.isInteger(value.coordinateSpace.height) && value.coordinateSpace.height >= 1) {
    attachment.coordinateSpace = {
      width: value.coordinateSpace.width,
      height: value.coordinateSpace.height,
    };
  }
  if (isObject(value.originalDimensions)
    && Number.isInteger(value.originalDimensions.width) && value.originalDimensions.width >= 1
    && Number.isInteger(value.originalDimensions.height) && value.originalDimensions.height >= 1) {
    attachment.originalDimensions = {
      width: value.originalDimensions.width,
      height: value.originalDimensions.height,
    };
  }
  return attachment;
}

/**
 * Collect valid image blocks from a content tree in encounter order.
 * Only `{type:'image', attachment}` nodes are considered; image bytes and
 * arbitrary strings are never read or retained.
 */
export function extractImageAttachments(value, limit = Infinity) {
  const found = [];
  const max = Number.isInteger(limit) && limit > 0 ? limit : Infinity;
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (found.length >= max || depth > 8 || node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
        if (found.length >= max) return;
      }
      return;
    }
    if (node.type === 'image') {
      const attachment = sanitizeAttachment(node.attachment);
      if (attachment) found.push(attachment);
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'attachment' || key === 'data') continue;
      walk(node[key], depth + 1);
      if (found.length >= max) return;
    }
  };
  walk(value, 0);
  return found;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function sessionKeyOf(session) {
  const id = session?.id;
  if (typeof id === 'string' && id.length > 0) return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return undefined;
}

function publicFrame(frame, now) {
  return {
    id: frame.id,
    at: frame.at,
    seq: frame.seq,
    ageMs: Math.max(0, now - frame.at),
    source: frame.source,
    width: frame.attachment.width,
    height: frame.attachment.height,
    bytes: frame.attachment.bytes,
    mediaType: frame.attachment.mediaType,
  };
}

export function createVisionMemory(rawConfig = {}, options = {}) {
  const config = normalizeVisionConfig(rawConfig);
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  const resolvePreset = typeof options.resolvePreset === 'function' ? options.resolvePreset : undefined;
  const sessions = new Map();
  let timer = null;
  let disposed = false;
  let nextId = 0;
  const nowMs = () => clock();

  const tracked = (session) => {
    if (!config.enabled) return false;
    if (!isObject(session)) return false;
    if (config.includeSubagents === false && isSubagent(session)) return false;
    return matchesPreset(session, config.presets, resolvePreset);
  };

  const totalBytes = (state) => state.frames.reduce((sum, frame) => sum + frame.attachment.bytes, 0);

  const trim = (state) => {
    while (state.frames.length > config.maxFrames) state.frames.shift();
    while (state.frames.length > 0 && totalBytes(state) > config.maxBytes) state.frames.shift();
    if (state.autoInjected instanceof Set) {
      const live = new Set(state.frames.map((frame) => frame.attachment.attachmentId));
      for (const id of state.autoInjected) {
        if (!live.has(id)) state.autoInjected.delete(id);
      }
    }
  };

  const prune = (state, now) => {
    const kept = state.frames.filter((frame) => now - frame.at <= config.ttlMs);
    if (kept.length !== state.frames.length) {
      state.frames = kept;
      if (state.autoInjected instanceof Set) {
        const live = new Set(kept.map((frame) => frame.attachment.attachmentId));
        for (const id of state.autoInjected) {
          if (!live.has(id)) state.autoInjected.delete(id);
        }
      }
    }
  };

  const evictSessions = () => {
    while (sessions.size > config.maxSessions) {
      let oldestKey;
      let oldestAt = Infinity;
      for (const [key, state] of sessions) {
        if (state.lastAccess < oldestAt) {
          oldestAt = state.lastAccess;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      sessions.delete(oldestKey);
    }
  };

  const stateFor = (session, now, { create = true } = {}) => {
    const key = sessionKeyOf(session);
    if (!key || !tracked(session)) return undefined;
    let state = sessions.get(key);
    if (!state && create) {
      state = {
        key,
        frames: [],
        seeded: false,
        createdAt: now,
        lastAccess: now,
        clearedAt: 0,
        autoInjected: new Set(),
        lastAutoInjectAt: 0,
      };
      sessions.set(key, state);
      evictSessions();
    }
    if (state) state.lastAccess = now;
    return state;
  };

  const addFrame = (state, attachment, meta, now) => {
    if (!attachment || attachment.bytes > config.maxBytes) return false;
    prune(state, now);
    // Same immutable attachment is one visual moment; adjacent duplicates are
    // not meaningful new frames and would waste the frame budget.
    if (state.frames.some((frame) => frame.attachment.attachmentId === attachment.attachmentId)) {
      return false;
    }
    const at = Number.isFinite(meta.at) ? meta.at : now;
    if (now - at > config.ttlMs) return false;
    state.frames.push({
      id: `frame-${++nextId}`,
      at,
      seq: Number.isFinite(meta.seq) ? meta.seq : null,
      source: clip(meta.source || 'tool', 32),
      attachment,
    });
    if (Number.isFinite(meta.seq)) {
      state.frames.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
    }
    trim(state);
    return true;
  };

  const addContent = (state, content, source, at, seq, now) => {
    let added = 0;
    for (const attachment of extractImageAttachments(content, config.maxFramesPerResult)) {
      if (addFrame(state, attachment, { at, seq, source }, now)) added += 1;
    }
    return added;
  };

  const seedFromSession = (session, state, now) => {
    state.seeded = true;
    // Best-effort recent-log backfill; live tools/result capture is the primary
    // path. If a future DSH removes this synchronous reader, backfill silently
    // degrades to empty and watching/capture keep working.
    if (config.backfillEvents <= 0 || !session || typeof session.ownEvents !== 'function') return;
    let events;
    try {
      events = session.ownEvents();
    } catch {
      return;
    }
    if (!Array.isArray(events) || events.length === 0) return;
    const recent = events.slice(-config.backfillEvents);
    const callNames = new Map();
    for (const event of recent) {
      if (!isObject(event)) continue;
      if (event.type === 'tool/call' && isObject(event.data)) {
        if (typeof event.data.callId === 'string' && typeof event.data.name === 'string') {
          callNames.set(event.data.callId, event.data.name);
        }
        continue;
      }
      const at = Number.isFinite(event.time) ? event.time : now;
      if (now - at > config.ttlMs) continue;
      let content;
      let source;
      if (event.type === 'user/message') {
        content = event.data?.content;
        source = 'user';
      } else if (event.type === 'tool/result') {
        const message = event.data?.message;
        if (!isObject(message)) continue;
        source = callNames.get(message.toolCallId) || 'tool';
        if (IGNORED_TOOLS.has(source)) continue;
        content = message.content;
      } else {
        continue;
      }
      addContent(state, content, source, at, event.seq, now);
    }
  };

  const ensureState = (session, now, { seed = true } = {}) => {
    const state = stateFor(session, now);
    if (!state) return undefined;
    prune(state, now);
    if (seed && !state.seeded) seedFromSession(session, state, now);
    return state;
  };

  const sweep = (now = nowMs()) => {
    for (const [key, state] of sessions) {
      prune(state, now);
      const idleSince = Math.max(state.clearedAt || 0, state.lastAccess || 0);
      if (state.frames.length === 0 && now - idleSince > config.ttlMs) sessions.delete(key);
    }
    evictSessions();
  };

  if (options.timer !== false && config.ttlMs > 0) {
    const interval = Math.min(30_000, Math.max(1_000, Math.floor(config.ttlMs / 2)));
    timer = setInterval(() => sweep(), interval);
    if (typeof timer.unref === 'function') timer.unref();
  }

  return {
    config,
    tracked,
    captureToolResult(exec, result) {
      if (disposed || !config.enabled) return 0;
      const name = clip(exec?.name || 'tool', 32);
      if (IGNORED_TOOLS.has(name)) return 0;
      const session = exec?.agent?.session;
      if (!tracked(session)) return 0;
      const now = nowMs();
      const state = stateFor(session, now);
      if (!state) return 0;
      prune(state, now);
      let added = 0;
      const seq = Number.isFinite(session?.seq) ? session.seq : undefined;
      const contents = [];
      if (result && typeof result === 'object') {
        contents.push(result.content);
        if (Array.isArray(result.additionalContexts)) {
          for (const message of result.additionalContexts) contents.push(message?.content);
        }
      }
      for (const content of contents) {
        added += addContent(state, content, name, now, seq, now);
        if (added >= config.maxFramesPerResult) break;
      }
      return added;
    },
    captureUserMessage(session, message, at = nowMs(), seq) {
      if (disposed || !config.enabled || !tracked(session)) return 0;
      const now = nowMs();
      const state = stateFor(session, now);
      if (!state) return 0;
      prune(state, now);
      return addContent(state, message?.content, 'user', at, seq, now);
    },
    status(session, at = nowMs()) {
      if (disposed) return { ok: false, error: 'ZHAO_VISION_DISPOSED', text: 'zhao_watch 已卸载。' };
      if (!config.enabled) return { ok: false, error: 'ZHAO_VISION_DISABLED', text: 'zhao_watch 已通过配置禁用。' };
      if (!tracked(session)) return { ok: false, error: 'ZHAO_VISION_UNTRACKED', text: 'zhao_watch 不跟踪当前会话（预设或子代理过滤）。' };
      const now = at;
      const state = ensureState(session, now);
      const frames = state?.frames || [];
      const bytes = state ? totalBytes(state) : 0;
      const lines = [
        `reel=${frames.length}f/${config.maxFrames} refs=${formatBytes(bytes)} ttl=${Math.round(config.ttlMs / 1000)}s`,
      ];
      frames.forEach((frame, index) => {
        const age = Math.max(0, Math.round((now - frame.at) / 1000));
        lines.push(`#${index + 1} age=${age}s source=${frame.source} ${frame.attachment.width}x${frame.attachment.height} ${formatBytes(frame.attachment.bytes)}`);
      });
      lines.push('note=memory-only attachment refs; DSH durable attachments are not deleted');
      return {
        ok: true,
        op: 'status',
        text: lines.join('\n'),
        view: {
          frames: frames.map((frame) => publicFrame(frame, now)),
          count: frames.length,
          maxFrames: config.maxFrames,
          bytes,
          maxBytes: config.maxBytes,
          ttlMs: config.ttlMs,
        },
      };
    },
    watch(session, { limit = 3 } = {}, at = nowMs()) {
      if (disposed) return { ok: false, error: 'ZHAO_VISION_DISPOSED', text: 'zhao_watch 已卸载。' };
      if (!config.enabled) return { ok: false, error: 'ZHAO_VISION_DISABLED', text: 'zhao_watch 已通过配置禁用。' };
      if (!tracked(session)) return { ok: false, error: 'ZHAO_VISION_UNTRACKED', text: 'zhao_watch 不跟踪当前会话（预设或子代理过滤）。' };
      if (!isIntegerInRange(limit, 1, VISION_MAX_WATCH_FRAMES)) {
        throw new TypeError(`zhao_watch: limit must be an integer from 1 to ${VISION_MAX_WATCH_FRAMES}`);
      }
      const now = at;
      const state = ensureState(session, now);
      const all = state?.frames || [];
      const shown = all.slice(-limit);
      const header = `reel=${all.length}f/${config.maxFrames} showing=${shown.length}f ttl=${Math.round(config.ttlMs / 1000)}s${shown.length === 0 ? ' no-recent-frames' : ''}`;
      return {
        ok: true,
        op: 'watch',
        text: header,
        frames: shown.map((frame) => {
          const base = publicFrame(frame, now);
          return { ...base, attachment: { ...frame.attachment } };
        }),
      };
    },
    clear(session, at = nowMs()) {
      if (disposed) return { ok: false, error: 'ZHAO_VISION_DISPOSED', text: 'zhao_watch 已卸载。' };
      if (!config.enabled) return { ok: false, error: 'ZHAO_VISION_DISABLED', text: 'zhao_watch 已通过配置禁用。' };
      if (!tracked(session)) return { ok: false, error: 'ZHAO_VISION_UNTRACKED', text: 'zhao_watch 不跟踪当前会话（预设或子代理过滤）。' };
      const now = at;
      const state = stateFor(session, now);
      const dropped = state?.frames.length || 0;
      if (state) {
        // Instance-local clear: it blocks log backfill in this live memory.
        // A plugin reload creates fresh memory and may backfill TTL frames.
        state.frames = [];
        state.seeded = true;
        state.clearedAt = now;
        state.lastAccess = now;
        state.autoInjected.clear();
        state.lastAutoInjectAt = 0;
      }
      return {
        ok: true,
        op: 'clear',
        dropped,
        text: `reel cleared: dropped=${dropped} frame refs; new frames start accumulating again; DSH durable attachments remain`,
      };
    },
    /**
     * Smart rehydration: only when a recent frame is completely absent from the
     * current model-facing messages (for example after compaction), inject a
     * bounded batch into the next admitted step through `agent.inject()`.
     *
     * Images that DSH still carries with `offloaded: true` are deliberately not
     * re-injected: DSH offloads them because the route required fewer images,
     * so re-attaching them would risk another IMAGE_OFFLOAD_REQUIRED failure.
     * Each frame is auto-injected at most once per live memory, and a per-session
     * cooldown prevents repeated batches if a step is delayed.
     */
    autoRehydrate(session, agent, at = nowMs()) {
      if (disposed) return { ok: false, error: 'ZHAO_VISION_DISPOSED', injected: 0 };
      if (!config.enabled) return { ok: false, error: 'ZHAO_VISION_DISABLED', injected: 0 };
      if (!config.autoInject) return { ok: true, injected: 0, reason: 'disabled' };
      if (!tracked(session)) return { ok: false, error: 'ZHAO_VISION_UNTRACKED', injected: 0 };
      if (!agent || typeof agent.inject !== 'function') return { ok: true, injected: 0, reason: 'no-agent' };
      if (typeof session.deriveMessages !== 'function') return { ok: true, injected: 0, reason: 'no-messages' };
      const now = at;
      const state = ensureState(session, now);
      if (!state || state.frames.length === 0) return { ok: true, injected: 0, reason: 'empty' };
      if (state.lastAutoInjectAt > 0 && now - state.lastAutoInjectAt < config.autoInjectCooldownMs) {
        return { ok: true, injected: 0, reason: 'cooldown' };
      }
      let messages;
      try {
        messages = session.deriveMessages();
      } catch {
        return { ok: true, injected: 0, reason: 'no-messages' };
      }
      if (!Array.isArray(messages)) return { ok: true, injected: 0, reason: 'no-messages' };
      const active = new Set();
      for (const message of messages) {
        if (!message || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          const attachmentId = block?.type === 'image' ? block.attachment?.attachmentId : undefined;
          if (typeof attachmentId === 'string' && attachmentId.length > 0) active.add(attachmentId);
        }
      }
      const recent = state.frames.slice(-config.autoInjectFrames);
      const missing = recent.filter((frame) => {
        const id = frame.attachment.attachmentId;
        return !active.has(id) && !state.autoInjected.has(id);
      });
      if (missing.length === 0) return { ok: true, injected: 0, reason: 'active' };
      const content = [{
        type: 'text',
        text: `[zhao visual recall] ${missing.length} recent frame(s) are no longer in the current request; re-attached from short-term visual memory.`,
      }];
      for (const frame of missing) {
        content.push({ type: 'image', attachment: { ...frame.attachment } });
      }
      const message = {
        id: randomUUID(),
        role: 'user',
        content,
        source: {
          kind: 'zhao-visual',
          form: 'notice',
          summary: `${missing.length} recent visual frame(s) re-attached`,
        },
      };
      try {
        agent.inject(message);
      } catch (error) {
        return { ok: false, error: 'ZHAO_VISION_INJECT_FAILED', injected: 0, text: String(error?.message || error).slice(0, 160) };
      }
      for (const frame of missing) state.autoInjected.add(frame.attachment.attachmentId);
      state.lastAutoInjectAt = now;
      return {
        ok: true,
        injected: missing.length,
        messageId: message.id,
        frames: missing.map((frame) => ({ ...publicFrame(frame, now), attachment: { ...frame.attachment } })),
      };
    },
    forget(session) {
      const key = sessionKeyOf(session);
      if (key) sessions.delete(key);
    },
    sweep,
    dispose() {
      disposed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      sessions.clear();
    },
  };
}
