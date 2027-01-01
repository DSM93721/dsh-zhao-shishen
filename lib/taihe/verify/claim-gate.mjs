// Optional strict scope/source declarations layered over the vendored
// claim:gate kernel. The vendored file stays unmodified: this wrapper strips
// the four extension keys before calling it and echoes them back verbatim.
import { gate as baseGate } from './vendor/claim.mjs';

const EXTENSION_KEYS = Object.freeze(['strict', 'scope', 'source', 'assumptions']);
const QUANTIFIERS = new Set(['forall', 'exists', 'none']);
const SOURCE_KINDS = new Set(['proved-here', 'cited', 'assumed', 'unknown']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// A self-declared metadata check only: it notices missing/blank/invalid
// declarations. It cannot tell whether a declared scope is the true one.
function metadataBlockers(args) {
  const blockers = [];
  const { scope, source, assumptions } = args;
  if (!isPlainObject(scope)) {
    blockers.push('strict: scope 缺失或不是对象');
  } else {
    if (!QUANTIFIERS.has(scope.quantifier)) blockers.push('strict: scope.quantifier 缺失或不在 forall|exists|none');
    if (!nonEmptyString(scope.domain)) blockers.push('strict: scope.domain 缺失或为空');
  }
  if (!isPlainObject(source)) {
    blockers.push('strict: source 缺失或不是对象');
  } else if (!SOURCE_KINDS.has(source.kind)) {
    blockers.push('strict: source.kind 缺失或不在 proved-here|cited|assumed|unknown');
  }
  if (assumptions !== undefined) {
    const ok = Array.isArray(assumptions)
      && assumptions.length <= 16
      && assumptions.every((item) => typeof item === 'string' && item.length <= 300);
    if (!ok) blockers.push('strict: assumptions 若提供须为 ≤16 条、每条 ≤300 字符的字符串数组');
  }
  return blockers;
}

export function strictClaimGate(input) {
  const raw = input === undefined || input === null ? {} : input;
  // Let the vendored kernel reject non-object input with its own message.
  if (!isPlainObject(raw)) return baseGate(raw);
  const hasExtension = EXTENSION_KEYS.some((key) => Object.hasOwn(raw, key));
  if (!hasExtension) return baseGate(raw);
  if (Object.hasOwn(raw, 'strict') && typeof raw.strict !== 'boolean') {
    throw new Error('claim:gate strict 必须是 boolean');
  }
  const baseArgs = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!EXTENSION_KEYS.includes(key)) baseArgs[key] = value;
  }
  const base = baseGate(baseArgs);
  const out = { ...base };
  // Echo exactly what the caller declared; never infer or fill these fields.
  if (Object.hasOwn(raw, 'scope')) out.scope = raw.scope;
  if (Object.hasOwn(raw, 'source')) out.source = raw.source;
  if (Object.hasOwn(raw, 'assumptions')) out.assumptions = raw.assumptions;
  if (Object.hasOwn(raw, 'strict')) out.strict = raw.strict;
  if (raw.strict === true) {
    const blockers = metadataBlockers(raw);
    if (blockers.length > 0) {
      // A failed required criterion stays FAIL. Otherwise missing or invalid
      // self-declared scope/source can never be promoted to PASS.
      if (base.verdict !== 'FAIL') {
        out.verdict = 'INCONCLUSIVE';
        out.status = 'INCONCLUSIVE';
        out.next = 'resolve blockers and rerun; do not report PASS while blockers remain';
      }
      out.metadataBlockers = blockers;
    }
  }
  return out;
}
