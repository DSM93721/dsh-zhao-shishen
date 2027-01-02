// Shared, pure formatters for the read-only immune senses. Both the root
// [ENV] card and the subagent [ENV-SUB] card render the same tiny summaries;
// keeping the formatters here means the two cards can never drift apart.
// Only counts, tool names, blocked state and remaining seconds are rendered —
// never argument hashes, arguments, error text or paths.

const MAX_SCAR_LINE = 96;
export const MAX_LOOP_LINE = 72;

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

// Very small read-only hint derived from an immune session summary: it appears
// only after identical-parameter failures reached the strike threshold, and
// disappears when the scar is cleared, forgiven or expired. It never blocks,
// forgives, or repeats failure text/arguments. `config.sensors` gates it with
// the same `feedback` switch as the rest of the card.
export function renderScarLine(summary, config) {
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

// Read-only cross-signature stall cue derived from a tiny in-memory behavior
// summary: { state:'stall', failures, distinct, spanMs }. Only three bounded
// integers reach the card. No tool names, keys, arguments, error text or paths
// exist in the summary; malformed input is ignored.
export function renderLoopLine(summary, config) {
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
// line and never breaks the card.
export function safeSignalText(renderLine) {
  try {
    return renderLine();
  } catch {
    return '';
  }
}
