// Shared, bounded, session-local web recency memo for ENV and ENV-SUB.
// Only hostnames, a coarse outcome class and a consecutive count are stored;
// never URL paths, queries, page text, credentials or raw error bodies.
//
// Failure classes stay for the full memo TTL because they are the actionable
// clues (rate limit, auth, timeout). A plain `ok` is the weakest evidence: it
// only says one recent fetch of that host returned without error, not that the
// site is reachable now. It therefore converges (expires) after at most
// WEB_OK_TTL_MS without a fresh success, independent of the longer failure TTL.

export const WEB_MEMO_TTL_MS = 30 * 60 * 1000;
export const WEB_OK_TTL_MS = 5 * 60 * 1000;
export const WEB_MEMO_MAX = 8;

function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
    .filter(Boolean)
    .join(' ')
    .slice(0, 1200);
}

// Coarse classification only. The memo stores no raw error body and no page
// text; it is a bounded, session-local hint, never a health verdict.
export function classifyWebOutcome(data) {
  const message = data?.message;
  if (!data?.error && !message?.isError) return 'ok';
  const error = data?.error;
  const errorText = typeof error === 'string'
    ? error
    : [error?.code, error?.message, error?.type].filter(Boolean).join(' ');
  const text = `${errorText} ${messageText(message)}`.slice(0, 1600);
  if (/timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|aborted/i.test(text)) return 'timeout';
  if (/\b429\b|rate.?limit|too many requests/i.test(text)) return '429';
  if (/\b403\b|forbidden|access denied/i.test(text)) return '403';
  if (/\b401\b|unauthori[sz]ed|login|log in|sign.?in/i.test(text)) return 'login';
  if (/\b404\b|not found/i.test(text)) return '404';
  return 'err';
}

export function webEntryTtlMs(entry, ttlMs, okTtlMs = Math.min(ttlMs, WEB_OK_TTL_MS)) {
  if (entry?.cls !== 'ok') return ttlMs;
  return Math.min(ttlMs, Number.isFinite(okTtlMs) && okTtlMs > 0 ? okTtlMs : WEB_OK_TTL_MS);
}

// Drop expired entries in place. Expiry is evaluated per class: success notes
// converge quickly, failure notes keep the configured memo TTL.
export function pruneWebMemo(map, now, ttlMs = WEB_MEMO_TTL_MS, okTtlMs) {
  if (!(map instanceof Map)) return;
  for (const [key, entry] of map) {
    if (!entry || !Number.isFinite(entry.at) || now - entry.at > webEntryTtlMs(entry, ttlMs, okTtlMs)) {
      map.delete(key);
    }
  }
}

export function noteWebMemo(map, host, outcome, options = {}) {
  if (!(map instanceof Map) || !host) return;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : WEB_MEMO_TTL_MS;
  const okTtlMs = Number.isFinite(options.okTtlMs) ? options.okTtlMs : Math.min(ttlMs, WEB_OK_TTL_MS);
  const max = Number.isInteger(options.max) && options.max > 0 ? options.max : WEB_MEMO_MAX;
  pruneWebMemo(map, now, ttlMs, okTtlMs);
  const previous = map.get(host);
  map.delete(host);
  map.set(host, {
    cls: outcome,
    at: now,
    // Count only consecutive same-class outcomes; this is a recency hint.
    count: previous && previous.cls === outcome ? (previous.count || 1) + 1 : 1,
  });
  while (map.size > max) map.delete(map.keys().next().value);
}
