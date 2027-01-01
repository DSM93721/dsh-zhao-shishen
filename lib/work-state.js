// Host-level, in-memory work state for writing-heavy sessions. It observes
// completed write/edit/apply_patch and shell results, lints only the files the
// model just wrote, tracks whether observed tests are stale, and injects a
// compact [WORK]/[ERR]/[DIAG]/[LINT] recovery card before model requests and
// a bounded turn-stopping reminder for unresolved work debt. No disk state,
// no network, no model calls, and no automatic test execution.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkJsSyntax,
  classifyLintKind,
  isCodeFile,
  lintContent,
} from './lint.js';
import { presetMatches, presetResolver } from './preset.js';

export const name = 'zhao-work-state';
export const inject = ['tools', 'systemPrompt'];

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
  maxChars: 640,
  maxFiles: 8,
  maxSessions: 32,
  maxFileBytes: 262_144,
  maxIssues: 4,
  lint: true,
  verify: true,
  jsCheck: true,
  finishCheck: true,
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));
const SHELL_TOOLS = new Set(['pwsh', 'bash']);
const ERROR_TAIL_LINES = 2;
const MAX_TAIL_CHARS = 180;
const MAX_FINISH_REMINDERS = 2;
const MAX_DIAGNOSTICS_SCANNED = 24;
const CONTROL_CODES = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'TOOL_CONTEXT_UNAVAILABLE',
  'UNKNOWN_TOOL',
  'HOST_UNSUPPORTED',
  'HOST_UNAVAILABLE',
  'ZHAO_SCAR_BLOCKED',
]);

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
  if (!isObject(raw)) throw new TypeError('zhao-work-state: config must be an object');
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`zhao-work-state: unknown config key "${key}"`);
  }
  const read = (key) => (raw[key] === undefined ? DEFAULT_CONFIG[key] : raw[key]);
  const enabled = read('enabled');
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-work-state: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao-work-state: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = read('includeSubagents');
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao-work-state: includeSubagents must be boolean or "perception"');
  }
  const limits = {
    maxChars: [160, 800, 'maxChars'],
    maxFiles: [1, 32, 'maxFiles'],
    maxSessions: [1, 128, 'maxSessions'],
    maxFileBytes: [16_384, 1_048_576, 'maxFileBytes'],
    maxIssues: [1, 12, 'maxIssues'],
  };
  const out = {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
  };
  for (const [key, [min, max, label]] of Object.entries(limits)) {
    const value = read(key);
    if (!isIntegerInRange(value, min, max)) {
      throw new TypeError(`zhao-work-state: ${label} must be an integer from ${min} to ${max}`);
    }
    out[key] = value;
  }
  for (const key of ['lint', 'verify', 'jsCheck', 'finishCheck']) {
    const value = read(key);
    if (typeof value !== 'boolean') throw new TypeError(`zhao-work-state: ${key} must be boolean`);
    out[key] = value;
  }
  return out;
}

function defaultReader(maxBytes) {
  return (absPath) => {
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) return { ok: false, reason: 'missing' };
      if (stat.size > maxBytes) return { ok: false, reason: 'too-large' };
      return { ok: true, text: fs.readFileSync(absPath, 'utf8') };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: false, reason: 'missing' };
      return { ok: false, reason: 'error' };
    }
  };
}

function createWork(now) {
  return {
    writes: 0,
    edits: 0,
    codeWrites: 0,
    files: new Map(),
    verify: null,
    finishCheck: null,
    lastAt: now,
  };
}

export function createWorkState(rawConfig = {}, options = {}) {
  const config = normalizeConfig(rawConfig);
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  return {
    config,
    resolvePreset: typeof options.resolvePreset === 'function' ? options.resolvePreset : undefined,
    sessions: new Map(),
    now: () => clock(),
    cwdOf: typeof options.cwdOf === 'function' ? options.cwdOf : ((session) => session?.header?.cwd),
    readText: typeof options.readText === 'function' ? options.readText : defaultReader(config.maxFileBytes),
    syntaxCheck: typeof options.syntaxCheck === 'function' ? options.syntaxCheck : checkJsSyntax,
  };
}

function sessionOf(exec) {
  const session = exec?.agent?.session;
  return session && typeof session === 'object' ? session : undefined;
}

function trackedSession(state, exec) {
  const session = sessionOf(exec);
  if (!session) return undefined;
  if (state.config.includeSubagents === false && isSubagent(session)) return undefined;
  if (!matchesPreset(session, state.config.presets, state.resolvePreset)) return undefined;
  return session;
}

function workFor(state, session, create = true) {
  const id = session?.id;
  if (typeof id !== 'string' || !id) return undefined;
  const existing = state.sessions.get(id);
  if (existing) {
    state.sessions.delete(id);
    state.sessions.set(id, existing);
    return existing;
  }
  if (!create) return undefined;
  const work = createWork(state.now());
  state.sessions.set(id, work);
  while (state.sessions.size > state.config.maxSessions) {
    state.sessions.delete(state.sessions.keys().next().value);
  }
  return work;
}

function readText(state, absPath) {
  try {
    const result = state.readText(absPath);
    if (typeof result === 'string') return { ok: true, text: result };
    if (result && typeof result === 'object' && typeof result.ok === 'boolean') return result;
  } catch {
    // Fall through to a failed read; lints stay fail-open.
  }
  return { ok: false, reason: 'error' };
}

function safeCwd(state, session) {
  try {
    const cwd = state.cwdOf(session);
    return typeof cwd === 'string' && cwd.trim() ? cwd : undefined;
  } catch {
    return undefined;
  }
}

function resolveTarget(state, session, rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return undefined;
  const cwd = safeCwd(state, session);
  const abs = cwd
    ? (path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw))
    : (path.isAbsolute(raw) ? path.normalize(raw) : undefined);
  let display;
  if (cwd && abs) {
    const rel = path.relative(cwd, abs);
    display = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(abs);
  } else if (abs) {
    display = path.basename(abs);
  } else {
    display = raw;
  }
  display = display.replace(/\\/g, '/');
  if (display.length > 80) display = `${display.slice(0, 40)}…${display.slice(-32)}`;
  return { abs, display };
}

export function extractPatchOps(input) {
  if (typeof input !== 'string') return [];
  const ops = [];
  let current;
  let currentIndex = -1;
  for (const line of input.split(/\r?\n/)) {
    const marker = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line);
    if (marker) {
      const op = marker[1] === 'Add' ? 'write' : marker[1] === 'Delete' ? 'delete' : 'edit';
      current = { op, path: marker[2] };
      ops.push(current);
      currentIndex = ops.length - 1;
      continue;
    }
    const move = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line);
    if (move && current) {
      // A move removes the old path: track only the destination, not a stale
      // source path that would later be read as missing and look like a lint skip.
      current = { op: 'edit', path: move[1] };
      ops[currentIndex] = current;
    }
  }
  return ops;
}

export function extractFileOps(exec) {
  const tool = exec?.name;
  const args = isObject(exec?.arguments) ? exec.arguments : undefined;
  if (!args) return [];
  if (tool === 'write' || tool === 'edit') {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) return [];
    return [{ op: tool === 'write' ? 'write' : 'edit', path: args.file_path }];
  }
  if (tool === 'apply_patch' && typeof args.input === 'string') return extractPatchOps(args.input);
  return [];
}

function commandLabel(command) {
  const pattern = (body, flags = 'i') => new RegExp(`(?:^|[;&|\\r\\n]\\s*)${body}`, flags);
  const rules = [
    ['test', pattern('(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?test\\b')],
    ['typecheck', pattern('(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(?:typecheck|type-check)\\b')],
    ['lint', pattern('(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?lint\\b')],
    ['build', pattern('(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?build\\b')],
    ['check', pattern('(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?check\\b')],
    ['test', pattern('node\\s+--test\\b')],
    ['check', pattern('node\\s+--check\\b')],
    ['test', pattern('(?:npx\\s+)?(?:vitest|jest|mocha)\\b')],
    ['test', pattern('(?:python\\d*|py)\\s+-m\\s+pytest\\b')],
    ['test', pattern('pytest\\b')],
    ['test', pattern('(?:go|cargo|dotnet|mvn|gradle|make)\\s+(?:test|run\\s+test)\\b')],
    ['test', pattern('cargo\\s+test\\b')],
    ['check', pattern('cargo\\s+check\\b')],
    ['lint', pattern('cargo\\s+clippy\\b')],
    ['typecheck', pattern('(?:npx\\s+|bunx\\s+|(?:pnpm|yarn)\\s+exec\\s+)?(?:tsc|vue-tsc|svelte-check)\\b')],
    ['typecheck', pattern('(?:pyright|basedpyright|mypy|pytype|pyre\\s+check)\\b')],
    ['typecheck', pattern('(?:python\\d*|py)\\s+-m\\s+(?:mypy|pyright|basedpyright)\\b')],
    ['check', pattern('deno\\s+check\\b')],
    ['build', pattern('cargo\\s+build\\b')],
    ['test', pattern('go\\s+test\\b')],
    ['check', pattern('go\\s+vet\\b')],
    ['lint', pattern('(?:ruff|pylint|flake8)\\b')],
    ['lint', pattern('biome\\s+(?:check|lint)\\b')],
    ['lint', pattern('eslint\\b')],
    ['check', pattern('git\\s+diff\\s+--check\\b')],
  ];
  for (const [label, regex] of rules) {
    if (regex.test(command)) return label;
  }
  return undefined;
}

export function extractVerifyCommand(exec) {
  if (!SHELL_TOOLS.has(exec?.name)) return undefined;
  const args = isObject(exec?.arguments) ? exec.arguments : undefined;
  if (typeof args?.command !== 'string' || args.run_in_background === true) return undefined;
  return commandLabel(args.command);
}

function controlError(result) {
  const code = result?.error?.info?.code || result?.error?.info?.name || result?.error?.code;
  return typeof code === 'string' && CONTROL_CODES.has(code);
}

function stripTerminalControls(value) {
  return String(value)
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B[@-_]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ');
}

function redactSecrets(text) {
  return text
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/([?&](?:token|key|secret|password|passwd|api[_-]?key|access_token)=)[^\s&'"]+/gi, '$1[redacted]')
    .replace(/\b(token|secret|password|passwd|api[_-]?key|authorization)\s*([=:])\s*['"]?[^\s;,'"]+/gi, '$1$2[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@');
}

function streamText(stream) {
  if (typeof stream === 'string') return stream;
  if (stream && typeof stream === 'object' && typeof stream.text === 'string') return stream.text;
  return '';
}

function resultText(result) {
  const value = result?.value;
  const stdout = streamText(value?.stdout);
  const stderr = streamText(value?.stderr);
  if (stdout.trim() || stderr.trim()) {
    // DSH's shell renderers present stdout first and a marked stderr section
    // last; mirror that order so the tail is the final failure evidence.
    return [stdout, stderr].filter((part) => part.trim()).join('\n');
  }
  const content = Array.isArray(result?.content)
    ? result.content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text).join('\n')
    : '';
  if (content.trim()) return content;
  const message = result?.error?.message || result?.error?.info?.message;
  return typeof message === 'string' ? message : '';
}

function tailOf(value, maxChars = MAX_TAIL_CHARS) {
  const cleaned = redactSecrets(stripTerminalControls(value));
  const lines = cleaned.split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tail = lines.slice(-ERROR_TAIL_LINES).join(' | ');
  return tail.length <= maxChars ? tail : `…${tail.slice(-(maxChars - 1))}`;
}

function extractDiagnostics(value, max = MAX_DIAGNOSTICS_SCANNED) {
  const text = stripTerminalControls(value);
  const found = [];
  const seen = new Set();
  for (const raw of text.split(/\r?\n/)) {
    if (found.length >= max) break;
    const line = raw.trim();
    if (!line) continue;
    let match;
    let file;
    let lineNo;
    let column;
    let severity;
    let code;
    let message;
    if ((match = /^(.*?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line))) {
      [, file, lineNo, column, severity, code, message] = match;
    } else if ((match = /^(.*?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line))) {
      [, file, lineNo, column, severity, code, message] = match;
    } else if ((match = /^(.*?):(\d+):(\d+)\s+-\s+(error|warning|note):\s*(.+)$/.exec(line))) {
      [, file, lineNo, column, severity, message] = match;
    } else if ((match = /^(.*?):(\d+):\s*(error|warning):\s*(.+)$/.exec(line))) {
      [, file, lineNo, severity, message] = match;
    } else {
      continue;
    }
    if (!code) {
      const bracket = /\s+\[([A-Za-z0-9_-]+)\]$/.exec(message);
      if (bracket) {
        code = bracket[1];
        message = message.slice(0, bracket.index).trim();
      }
    }
    const key = `${file}|${lineNo}|${column || ''}|${severity}|${code || ''}|${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      file: clip(file, 120),
      line: Number(lineNo),
      column: column === undefined ? undefined : Number(column),
      severity,
      code: code || undefined,
      message: clip(redactSecrets(message), 140),
    });
  }
  return found;
}

function locationOf(state, session, file) {
  const target = resolveTarget(state, session, file);
  return target?.display || clip(String(file || '').replace(/\\/g, '/'), 80);
}

function failureEvidence(state, session, result) {
  const raw = resultText(result);
  const all = extractDiagnostics(raw);
  return {
    tail: tailOf(raw),
    diagnostics: all.map((item) => ({ ...item, file: locationOf(state, session, item.file) })),
  };
}

function observeVerify(state, work, session, exec, result, now) {
  const label = extractVerifyCommand(exec);
  if (!label || !state.config.verify) return undefined;
  if (result?.value?.kind === 'background' || exec?.arguments?.run_in_background === true) {
    return { kind: 'verify-ignored', label };
  }
  if (result?.isError === true && controlError(result)) return { kind: 'verify-ignored', label };
  const value = result?.value;
  const foreground = value && typeof value === 'object' && value.kind === 'foreground';
  let failed;
  if (result?.isError === true) {
    failed = true;
  } else if (foreground) {
    // A foreground timeout/abort can carry exitCode null; it is still a
    // failed verification, not "no evidence".
    failed = value.exitCode !== 0 || value.timedOut === true || value.aborted === true || value.stopped !== undefined;
  } else if (value && Number.isFinite(value.exitCode)) {
    failed = value.exitCode !== 0 || value.timedOut === true || value.aborted === true || value.stopped !== undefined;
  } else {
    // A command without a foreground exit code is not evidence of a result.
    return { kind: 'verify-ignored', label };
  }
  const verify = {
    result: failed ? 'fail' : 'pass',
    label,
    at: now,
    atCodeWrites: work.codeWrites,
  };
  if (failed) {
    if (Number.isFinite(value?.exitCode)) verify.exitCode = value.exitCode;
    if (value?.timedOut === true) verify.timedOut = true;
    if (value?.aborted === true) verify.aborted = true;
    const evidence = failureEvidence(state, session, result);
    if (evidence.tail) verify.tail = evidence.tail;
    if (evidence.diagnostics.length > 0) {
      verify.diagnosticCount = evidence.diagnostics.length;
      verify.diagnostics = evidence.diagnostics.slice(0, state.config.maxIssues);
    }
  }
  work.verify = verify;
  work.lastAt = now;
  return {
    kind: 'verify',
    label,
    status: failed ? 'fail' : 'pass',
    ...(verify.tail ? { hasTail: true } : {}),
    ...(verify.diagnostics ? { diagnostics: verify.diagnosticCount } : {}),
  };
}

function lintFor(state, display, abs) {
  const kind = classifyLintKind(display);
  if (!state.config.lint) return { kind, lintStatus: 'off', issues: [] };
  if (kind === 'other') return { kind, lintStatus: 'unsupported', issues: [] };
  if (!abs) return { kind, lintStatus: 'skipped', issues: [] };
  const read = readText(state, abs);
  if (!read.ok) return { kind, lintStatus: 'skipped', issues: [] };
  const result = lintContent(display, read.text, {
    absPath: abs,
    jsCheck: state.config.jsCheck,
    syntaxCheck: state.syntaxCheck,
  });
  if (!result.supported) return { kind, lintStatus: 'unsupported', issues: [] };
  return { kind, lintStatus: result.skipped ? 'skipped' : 'checked', issues: result.issues };
}

function applyFileOps(state, work, session, ops, now) {
  let recorded = 0;
  for (const op of ops) {
    const target = resolveTarget(state, session, op.path);
    if (!target) continue;
    const key = target.abs || `rel:${target.display}`;
    if (op.op === 'delete') {
      work.edits += 1;
      work.files.delete(key);
      work.lastAt = now;
      recorded += 1;
      continue;
    }
    if (op.op === 'write') work.writes += 1;
    else work.edits += 1;
    if (isCodeFile(target.display)) work.codeWrites += 1;
    const linted = lintFor(state, target.display, target.abs);
    work.files.delete(key);
    work.files.set(key, {
      display: target.display,
      abs: target.abs,
      kind: linted.kind,
      lintStatus: linted.lintStatus,
      issues: linted.issues,
      lastAt: now,
      lastOp: op.op,
    });
    while (work.files.size > state.config.maxFiles) {
      work.files.delete(work.files.keys().next().value);
    }
    work.lastAt = now;
    recorded += 1;
  }
  return recorded;
}

/**
 * Observe one final tool outcome. Returns a small diagnostic for tests; never
 * throws into the tool-result feed. Remote-host writes are ignored.
 */
export function observeToolResult(state, exec, result, now = state.now()) {
  try {
    const session = trackedSession(state, exec);
    if (!session) return { kind: 'ignored' };
    if (exec?.host) return { kind: 'ignored' };
    const work = workFor(state, session, true);
    if (!work) return { kind: 'ignored' };
    if (SHELL_TOOLS.has(exec.name)) {
      return observeVerify(state, work, session, exec, result, now) || { kind: 'ignored' };
    }
    const ops = extractFileOps(exec);
    if (ops.length === 0) return { kind: 'ignored' };
    if (result?.isError === true) return { kind: 'ignored-error' };
    const recorded = applyFileOps(state, work, session, ops, now);
    return { kind: 'files', recorded, ops: ops.length };
  } catch {
    return { kind: 'ignored-error' };
  }
}

function verifyStatusOf(work) {
  if (!work.verify) return work.codeWrites > 0 ? 'unknown' : undefined;
  if (work.verify.result === 'fail') return 'fail';
  return work.codeWrites > work.verify.atCodeWrites ? 'stale' : 'pass';
}

function lintStats(work) {
  let checked = 0;
  let skipped = 0;
  const issues = [];
  for (const file of work.files.values()) {
    if (file.lintStatus === 'checked') checked += 1;
    else if (file.lintStatus === 'skipped') skipped += 1;
    for (const issue of file.issues || []) issues.push({ file, issue });
  }
  return { checked, skipped, issues };
}

function formatIssue(issue) {
  const line = Number.isInteger(issue.line) ? `:${issue.line}` : '';
  const message = issue.message ? `(${clip(issue.message, 40)})` : '';
  return `${issue.rule}${line}${message}`;
}

function failureExit(verify) {
  if (verify.timedOut) return 'timeout';
  if (verify.aborted) return 'aborted';
  if (Number.isFinite(verify.exitCode)) return String(verify.exitCode);
  return 'error';
}

function formatDiagnostic(diagnostic) {
  const column = Number.isInteger(diagnostic.column) ? `:${diagnostic.column}` : '';
  const code = diagnostic.code ? ` ${diagnostic.code}` : '';
  return `${clip(`${diagnostic.file}:${diagnostic.line}${column}`, 44)}${code} ${clip(diagnostic.message, 56)}`;
}

export function buildWorkContext(work, config) {
  if (!work) return '';
  const files = work.files instanceof Map ? work.files : new Map();
  if (work.writes === 0 && work.edits === 0 && files.size === 0 && !work.verify) return '';
  const parts = [];
  if (work.writes > 0) parts.push(`wrote=${work.writes}`);
  if (work.edits > 0) parts.push(`edited=${work.edits}`);
  if (config.verify) {
    const status = verifyStatusOf(work);
    if (status) parts.push(`verify=${status}`);
  }
  let stats;
  if (config.lint) {
    stats = lintStats(work);
    if (stats.issues.length > 0) parts.push(`lint=issues:${stats.issues.length}`);
    else if (stats.checked > 0 && stats.skipped > 0) parts.push('lint=partial');
    else if (stats.checked > 0) parts.push('lint=ok');
    else if (stats.skipped > 0) parts.push('lint=skipped');
  }
  if (files.size > 0) parts.push(`files=${files.size}`);
  if (files.size > 0) {
    const recent = [...files.values()].slice(-2).reverse().map((file) => clip(file.display, 32));
    parts.push(`recent=${recent.join(',')}`);
  }
  const lines = [`[WORK] ${parts.join(' ')}`];
  if (config.verify && work.verify?.result === 'fail') {
    const tail = work.verify.tail || '(no output captured)';
    lines.push(`[ERR] ${work.verify.label} exit=${failureExit(work.verify)}: ${tail}`);
  }
  if (config.verify && work.verify?.diagnostics?.length > 0) {
    const total = Number.isInteger(work.verify.diagnosticCount)
      ? work.verify.diagnosticCount
      : work.verify.diagnostics.length;
    const listed = work.verify.diagnostics.slice(0, config.maxIssues);
    let line = `[DIAG] ${work.verify.label} count=${total} ${listed.map(formatDiagnostic).join('; ')}`;
    if (total > listed.length) line += ` +${total - listed.length}`;
    lines.push(line);
  }
  if (config.lint && stats && stats.issues.length > 0) {
    const entries = stats.issues.slice(0, config.maxIssues)
      .map(({ file, issue }) => `${clip(file.display, 36)}:${formatIssue(issue)}`);
    let line = `[LINT] checked=${stats.checked} issues=${stats.issues.length} ${entries.join('; ')}`;
    if (stats.issues.length > config.maxIssues) line += ` +${stats.issues.length - config.maxIssues}`;
    lines.push(line);
  }
  let text = lines.join('\n');
  if (text.length > config.maxChars) text = `${text.slice(0, Math.max(0, config.maxChars - 1))}…`;
  return text;
}

function workDebt(work, config) {
  const debt = [];
  if (config.lint) {
    const stats = lintStats(work);
    if (stats.issues.length > 0) debt.push(`lint=issues:${stats.issues.length}`);
  }
  if (config.verify) {
    const status = verifyStatusOf(work);
    if (status && status !== 'pass') debt.push(`verify=${status}`);
  }
  return debt;
}

function debtSignature(work, config, debt) {
  const parts = [debt.join(',')];
  if (config.verify && work.verify && work.verify.result === 'fail') {
    const verify = work.verify;
    parts.push(`v:${verify.label}:${verify.at}:${verify.atCodeWrites}:${verify.exitCode ?? ''}:${verify.timedOut ? 1 : 0}:${verify.aborted ? 1 : 0}:${verify.diagnosticCount || 0}`);
  } else if (config.verify) {
    parts.push(`v:${verifyStatusOf(work) || ''}:${work.codeWrites}`);
  }
  if (config.lint) {
    const stats = lintStats(work);
    parts.push(`l:${stats.issues.map(({ file, issue }) => `${path.basename(file.abs || file.display)}|${file.lastAt}|${issue.rule}|${issue.line ?? ''}`).join(',')}`);
  }
  return parts.join('|');
}

export function buildFinishCheckMessage(work, config) {
  const debt = workDebt(work, config);
  if (debt.length === 0) return '';
  const card = buildWorkContext(work, config);
  return `[zhao finish check] Unresolved before finishing: ${debt.join(', ')}. ${card} Fix or rerun verification; if leaving debt intentionally, say so and why. Do not claim checks passed without running them.`;
}

function maybeFinishCheck(state, agent, turn, signal) {
  if (!state.config.finishCheck || signal?.aborted === true) return undefined;
  const session = agent?.session;
  if (!session || !matchesPreset(session, state.config.presets, state.resolvePreset)) return undefined;
  // perception-only subagents get work cards but not root-style finish steering.
  if (isSubagent(session) && state.config.includeSubagents !== true) return undefined;
  const work = workFor(state, session, false);
  if (!work) return undefined;
  const debt = workDebt(work, state.config);
  if (debt.length === 0) return undefined;
  if (typeof agent.steer !== 'function') return undefined;
  const signature = debtSignature(work, state.config, debt);
  const currentTurn = Number.isFinite(turn) ? turn : -1;
  if (!work.finishCheck || work.finishCheck.turn !== currentTurn) {
    work.finishCheck = { turn: currentTurn, signature: '', count: 0 };
  }
  const guard = work.finishCheck;
  if (guard.count >= MAX_FINISH_REMINDERS) return undefined;
  if (guard.count > 0 && guard.signature === signature) return undefined;
  const text = buildFinishCheckMessage(work, state.config);
  if (!text) return undefined;
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'zhao-work',
      form: 'notice',
      summary: 'finish check: unresolved work debt',
    },
  };
  try {
    agent.steer(message);
  } catch {
    return undefined;
  }
  guard.signature = signature;
  guard.count += 1;
  return { kind: 'finish-check', debt, signature };
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return () => {};
  if (!ctx?.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ZHAO_WORK_UNAVAILABLE: zhao-work-state requires ctx.systemPrompt.context');
  }
  const state = createWorkState(config, {
    resolvePreset: presetResolver(ctx),
    cwdOf: (session) => {
      try {
        const service = ctx.get?.('workingDirectory');
        if (service && typeof service.get === 'function') {
          const current = service.get(session);
          if (typeof current === 'string' && current) return current;
        }
      } catch {
        // Fall back to the session header below.
      }
      return session?.header?.cwd;
    },
  });
  const disposers = [];
  if (typeof ctx.on === 'function') {
    const offResult = ctx.on('tools/result', (exec, result) => {
      try { observeToolResult(state, exec, result); } catch { /* keep the tool feed fail-open */ }
    });
    if (typeof offResult === 'function') disposers.push(offResult);
    const offDisposed = ctx.on('session/disposed', (session) => {
      try { if (typeof session?.id === 'string') state.sessions.delete(session.id); } catch { /* best effort */ }
    });
    if (typeof offDisposed === 'function') disposers.push(offDisposed);
    if (config.finishCheck) {
      const offStopping = ctx.on('agent/turn-stopping', (payload) => {
        try {
          maybeFinishCheck(state, payload?.agent, payload?.turn, payload?.signal);
        } catch {
          // A finish reminder is advisory: never let it break the turn boundary.
        }
      });
      if (typeof offStopping === 'function') disposers.push(offStopping);
    }
  }
  let disposeContext;
  try {
    disposeContext = ctx.systemPrompt.context({
      name: 'zhao:work',
      order: 235,
      // Required so the in-memory recovery card survives optional runtime
      // context suppression; the provider still returns '' outside scope.
      required: true,
      interpolate: false,
      text: ({ session }) => {
        if (!session) return '';
        if (!matchesPreset(session, config.presets, state.resolvePreset)) return '';
        if (config.includeSubagents === false && isSubagent(session)) return '';
        const work = workFor(state, session, false);
        return work ? buildWorkContext(work, config) : '';
      },
    });
  } catch (error) {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* keep cleaning up */ }
    }
    throw error;
  }
  if (typeof disposeContext === 'function') disposers.push(disposeContext);
  return () => {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch { /* keep cleaning up */ }
    }
  };
}
