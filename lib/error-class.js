// Shared, structural classification for tool outcomes. Only machine-readable
// error codes/names are inspected; no message text is matched and nothing is
// stored or transmitted. Control/cancellation outcomes are not tool failures
// and must not pollute [ENV] fb, [ENV-SUB] fb, [META] errorRate, [WORK] verify
// or the immune reflex.
export const CONTROL_ERROR_CODES = Object.freeze([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'TOOL_CONTEXT_UNAVAILABLE',
  'UNKNOWN_TOOL',
  'HOST_UNSUPPORTED',
  'HOST_UNAVAILABLE',
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_PREPARATION_FAILED',
  'SANDBOX_INVALID_TEMP_ROOT',
  'SANDBOX_ESCALATION_REJECTED',
  'SANDBOX_ESCALATION_CANCELLED',
  'SANDBOX_ESCALATION_UNAVAILABLE',
  'ZHAO_SCAR_BLOCKED',
]);

const CONTROL_CODES = new Set(CONTROL_ERROR_CODES);

// Feedback counters ([ENV]/[ENV-SUB] toolErr, [META] errorRate) measure
// execution failures, not every "did not run" state. Cancellations, approval
// outcomes and the immune plugin's own deliberate block are excluded. Tooling
// mistakes such as UNKNOWN_TOOL or HOST_UNAVAILABLE remain visible errors.
export const TELEMETRY_IGNORED_ERROR_CODES = Object.freeze([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'ZHAO_SCAR_BLOCKED',
]);

const TELEMETRY_IGNORED_CODES = new Set(TELEMETRY_IGNORED_ERROR_CODES);

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Best-effort extraction of a structured error code from the shapes observed
 * in tool results and session events. Free-form messages are never classified.
 */
export function errorCodeOf(source) {
  if (!source || typeof source !== 'object') return undefined;
  const directString = nonEmptyString(source.error);
  if (directString) return directString;
  const holder = source.error && typeof source.error === 'object' ? source.error : source;
  const info = holder.info && typeof holder.info === 'object' ? holder.info : undefined;
  const candidates = [
    info?.code, info?.name,
    holder.code, holder.name,
    source.info?.code, source.info?.name,
    source.code, source.name,
  ];
  for (const candidate of candidates) {
    const code = nonEmptyString(candidate);
    if (code) return code;
  }
  return undefined;
}

export function isControlErrorCode(code) {
  return typeof code === 'string' && CONTROL_CODES.has(code.trim());
}

export function isControlError(source) {
  return isControlErrorCode(errorCodeOf(source));
}

export function isTelemetryIgnoredError(source) {
  const code = errorCodeOf(source);
  return typeof code === 'string' && TELEMETRY_IGNORED_CODES.has(code);
}
