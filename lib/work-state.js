// Host-level, in-memory work state for writing-heavy sessions. It observes
// completed write/edit/apply_patch and shell results, lints only the files the
// model just wrote, tracks whether observed tests are stale, and injects a
// compact [WORK]/[ERR]/[DIAG]/[LINT] recovery card before model requests and
// a bounded turn-stopping reminder for unresolved work debt. No disk state,
// no network, no model calls, and no automatic test execution.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkJsSyntax,
  classifyLintKind,
  isCodeFile,
  lintContent,
} from './lint.js';
import { presetMatches, presetResolver } from './preset.js';
import { normalizeFeedback } from './check-feedback.js';
import { isControlError } from './error-class.js';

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
  checkHint: true,
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));
const SHELL_TOOLS = new Set(['pwsh', 'bash']);
const ERROR_TAIL_LINES = 2;
const MAX_TAIL_CHARS = 180;
const MAX_FINISH_REMINDERS = 2;
const MAX_DIAGNOSTICS_SCANNED = 24;
// Hard bound on lint-debt records retained after a file has rolled out of the
// recent-files window. Recent clean files keep turning over at `maxFiles`;
// unresolved issues are not silently forgotten just because newer files came.
export const MAX_RETAINED_DEBT_FILES = 64;
// Bounds for the only subprocess a refresh may start: parse-only `node --check`
// for tracked .js/.mjs/.cjs whose decoded text changed (or whose previous
// syntax check was skipped). Per refresh: at most this many subprocess-using
// entries and this much wall time spent inside them; the rest stay skipped and
// are retried on a later refresh. Other lint kinds stay in-process.
export const MAX_JS_CHECKS_PER_REFRESH = 2;
const REFRESH_JS_TIMEOUT_MS = 400;
const REFRESH_JS_TIME_BUDGET_MS = 300;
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
  for (const key of ['lint', 'verify', 'jsCheck', 'finishCheck', 'checkHint']) {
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
    // Files evicted from the recent window while they still carried lint
    // issues. They keep their debt (and are re-linted on refresh) until a clean
    // rewrite, an observed delete or a disk change resolves it.
    retired: new Map(),
    // Verification evidence is kept per class (test/typecheck/lint/build/
    // check): at most one unresolved failure per class, plus the most recent
    // pass. A passing command only clears a failure of its own class recorded
    // for the same normalised command; a lint pass must not erase a failing
    // test run, and a narrower run of another command must not erase a broader
    // failure. `verify` remains the most recently observed record for
    // field-level compatibility; it may be a pass while a failure is pending.
    verify: null,
    verifyPass: null,
    verifyFails: new Map(),
    verifySeq: 0,
    finishCheck: null,
    // Per-turn perception cue: did this turn write a document without any
    // executed zhao_check, and what did the last executed check report?
    // Reset on turn/start; never blocks or steers.
    // turnEpoch counts observed turn/start boundaries only; it is a relative
    // age marker, not a clock or a persisted conversation turn id.
    turnEpoch: 0,
    turnCheck: { docWrote: false, checkUsed: false, lastCheck: undefined, writeEpoch: 0, earlier: undefined },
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
      // A move removes the source and writes the destination. Keep both facts
      // on one op: the destination is linted, while the source path is retired
      // from tracking (and, if it was code, counts as a code change).
      current = { op: 'edit', path: move[1], from: current.path };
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

// Split a shell command into top-level segments without interpreting quoted
// text. Semicolons/newlines/pipes inside a quoted argument are data, not a
// second command, so `git commit -m "fix; npm test"` is not verification.
// pwsh uses backticks for escaping and backslashes as path characters; bash
// uses backslashes. Treating both as POSIX either invents a command after a
// pwsh line continuation or swallows a real one after "C:\dir\".
function shellSegments(command, powershell = false) {
  const segments = [];
  let start = 0;
  let quote;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") {
        if (powershell && command[index + 1] === "'") index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (powershell) {
        if (char === '`') index += 1;
        else if (char === '"' && command[index + 1] === '"') index += 1;
        else if (char === '"') quote = undefined;
      } else if (char === '\\') index += 1;
      else if (char === '"') quote = undefined;
      continue;
    }
    if (powershell ? char === '`' : char === '\\') {
      index += 1;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '#' && (index === start || /\s/.test(command[index - 1] || ''))) {
      // A shell comment runs to the end of the line; text inside it is not a
      // command. Keep the preceding part and resume after the newline.
      segments.push(command.slice(start, index));
      const newline = command.indexOf('\n', index);
      if (newline === -1) {
        start = command.length;
        break;
      }
      start = newline + 1;
      index = newline;
    } else if (char === '&' && (command[index - 1] === '>' || command[index + 1] === '>')) {
      // Redirection (`2>&1`, `>&2`, `&>out`) is part of this command, not a
      // background separator. In particular `npm test 2>&1` did run tests.
      continue;
    } else if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '\r') {
      segments.push(command.slice(start, index));
      start = index + 1;
    }
  }
  segments.push(command.slice(start));
  return segments.filter((segment) => segment.trim());
}

// Invocations that inspect, configure, collect, list, plan or dry-run without
// executing the check. They can exit 0 without running one real test or rule,
// so they must not become verification evidence. `-v` is intentionally
// command-specific (see below): it is a version flag for tsc/eslint/jest but
// verbose test execution for pytest/go. Tokens are matched as standalone
// words; free-form output is never inspected.
// A selector or title can be a quoted phrase that merely mentions a flag
// (`pytest -k "handles --list option"`). Drop quoted spans that contain
// whitespace before looking for informational switches; a quoted single
// token is a real argument word and is kept (without the quotes).
function stripQuotedDescriptions(segment) {
  return segment.replace(/(["'])(.*?)\1/g, (whole, quote, inner) => {
    if (!inner || /\s/.test(inner)) return ' ';
    // Keep a single-token quoted value in place: `-run='^$'` must become
    // `-run=^$` (not `-run= ^$ `), and `--show-only="json-v1"` must stay
    // joined to its `=`.
    return inner;
  });
}

function informationalInvocation(segment) {
  segment = stripQuotedDescriptions(segment);
  if (/(?:^|\s)['"]?(?:--version|--help|-h|--collect-only|--co|--listtests|--listtestsonly|--list-tests|--list|--showconfig|--print-config|--no-run|--fixtures|--markers|--cache-show|--clear-cache|--clearcache|--listfilesonly)['"]?(?=\s|$)/i.test(segment)) {
    return true;
  }
  // Explicit boolean spelling of list mode; `--listTests=false` stays eligible.
  if (/(?:^|\s)['"]?--(?:listtests|listtestsonly|list-tests)['"]?=(?!false(?=\s|$))\S+/i.test(segment)) return true;
  // No-execution switches; a `=value` spelling (for example
  // `--passWithNoTests=true`) asks for the same no-op and is excluded too.
  // `--dry-run` is handled per runner below: npm's own `--dry-run` flag still
  // runs the named script, while a dry-run flag forwarded after the script
  // word (or given to a known test runner) means nothing ran.
  if (/(?:^|\s)['"]?(?:--setup-plan|--passwithnotests|--nobuild|--fix-dry-run)['"]?(?:=\S+)?(?=\s|$)/i.test(segment)) {
    return true;
  }
  // Watch mode has no completed verdict: the process stays resident, or may
  // exit after an initial compilation while still watching. A bare `--watch`
  // is therefore not evidence; `--watch=false` (watch explicitly disabled) is
  // not matched and stays eligible.
  // `--watch false` explicitly disables watch (a boolean value spelling some
  // tools accept) and stays eligible, like `--watch=false`.
  if (/(?:^|\s)['"]?(?:--watch|--watchall)['"]?(?!\s+false(?=\s|$))(?=\s|$)/i.test(segment)) return true;
  // `-v` is a version flag for these tools (not verbose execution). Allow a
  // path or wrapper before the binary, since `./node_modules/.bin/tsc -v`
  // reports a version just like `tsc -v`.
  if (/(?:^|[\s\\/])(?:tsc|vue-tsc|svelte-check|eslint|jest|vitest|mocha)(?:\.(?:cmd|exe|bat))?\s+(?:.*\s)?-(?:v|version)(?=\s|$)/i.test(segment)) {
    return true;
  }
  // `go test -c` only compiles the test binary and `-list` only enumerates
  // tests; both can exit 0 without running one. Keep these flags case-sensitive.
  if (/(?:^|\s)go\s+test\b.*\s-(?:list|c)(?=\s|=|$)/.test(segment)) return true;
  if (/(?:^|[\s\\/])vitest(?:\.(?:cmd|exe|bat))?\s+(?:run\s+)?list(?=\s|$)/.test(segment)) return true;
  return false;
}

// Closed vocabulary of coarse runner families. A runner token comes only from
// the fixed recognition table below (or, for legacy records, is absent); it is
// never sliced out of raw command text, so no arguments, paths, flags or
// secrets can ride along into the card.
function safeVerifyRunner(runner) {
  return typeof runner === 'string' && /^[a-z][a-z0-9-]{0,15}$/.test(runner) ? runner : undefined;
}

function stripWrappingQuotes(value) {
  const text = String(value ?? '');
  if (text.length >= 2 && ((text[0] === "'" && text.at(-1) === "'") || (text[0] === '"' && text.at(-1) === '"'))) {
    return text.slice(1, -1);
  }
  return text;
}

// Conservative "this pattern matches every possible non-empty test name"
// checks for RE2/JS-style regexes used by test skip selectors. A pattern that
// can match the empty string matches every name under an unanchored search;
// a pattern whose core is a universal dot/character-class also matches all
// non-empty names. Unknown syntax returns false (never claim a universal skip
// without checking). This is not a regex prover.
function regexNullable(pattern) {
  let i = 0;
  const len = pattern.length;
  function parseAlt() {
    let nullable = parseConcat();
    while (i < len && pattern[i] === '|') {
      i++;
      nullable = parseConcat() || nullable;
    }
    return nullable;
  }
  function parseConcat() {
    let nullable = true;
    while (i < len && pattern[i] !== '|' && pattern[i] !== ')') {
      let atom = parseAtom();
      const c = pattern[i];
      if (c === '*' || c === '?' || c === '+') {
        i++;
        if (c !== '+') atom = true;
        if (pattern[i] === '?') i++;
      } else if (c === '{') {
        const quant = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
        if (quant) {
          const min = Number(quant[1]);
          i += quant[0].length;
          if (min === 0) atom = true;
          if (pattern[i] === '?') i++;
        }
      }
      nullable = nullable && atom;
    }
    return nullable;
  }
  function parseAtom() {
    const c = pattern[i];
    if (c === '(') {
      i++;
      if (pattern[i] === '?') {
        if (pattern[i + 1] === ':') {
          i += 2;
        } else if (pattern.startsWith('?P<', i)) {
          const close = pattern.indexOf('>', i + 3);
          if (close < 0) throw new Error('bad group');
          i = close + 1;
        } else {
          i++;
          while (i < len && /[imsU-]/.test(pattern[i])) i++;
          if (pattern[i] === ')') {
            i++;
            return true;
          }
          if (pattern[i] !== ':') throw new Error('bad group');
          i++;
        }
      }
      const inner = parseAlt();
      if (pattern[i] !== ')') throw new Error('unclosed group');
      i++;
      return inner;
    }
    if (c === '[') {
      i++;
      if (pattern[i] === '^') i++;
      if (pattern[i] === ']') i++;
      while (i < len && pattern[i] !== ']') {
        if (pattern[i] === '\\') i++;
        i++;
      }
      if (pattern[i] !== ']') throw new Error('unclosed class');
      i++;
      return false;
    }
    if (c === '\\') {
      i++;
      const e = pattern[i];
      if (e === 'b' || e === 'B' || e === 'A' || e === 'z') {
        i++;
        return true;
      }
      if (e === 'Q') {
        i++;
        const end = pattern.indexOf('\\E', i);
        const content = end < 0 ? pattern.slice(i) : pattern.slice(i, end);
        i = end < 0 ? len : end + 2;
        return content.length === 0;
      }
      if (e === 'p' || e === 'P') {
        i++;
        if (pattern[i] === '{') {
          const end = pattern.indexOf('}', i);
          i = end < 0 ? len : end + 1;
        }
        return false;
      }
      i++;
      return false;
    }
    if (c === '^' || c === '$') {
      i++;
      return true;
    }
    if (c === undefined) throw new Error('unexpected end');
    i++;
    return false;
  }
  try {
    return parseAlt() && i === len;
  } catch {
    return false;
  }
}

const JS_TEST_NAME_SAMPLES = [
  'TestA', 'TestFoo', 'TestReal', 'TestX', 'a', 'b', 'A1', '_x', 'Test with space', 'Test-1', 'z9',
];
// Go top-level test/benchmark/example functions always start with Test/
// Benchmark/Example/Fuzz-style identifiers; use Test-prefixed names so a
// pattern like `Test` or `^Test` is also recognised as matching all of them.
const GO_TEST_NAME_SAMPLES = [
  'TestA', 'TestFoo', 'TestReal', 'TestX', 'Test_1', 'Test-1', 'Test with space', 'Test1', 'TestZ9',
];

function approximateJsRegex(pattern) {
  let ci = false;
  let dotAll = false;
  let multiline = false;
  for (const m of pattern.matchAll(/\(\?([imsU]*)(?:-([imsU]*))?([:)])/g)) {
    const flags = `${m[1] ?? ''}${m[2] ?? ''}`;
    if (flags.includes('i')) ci = true;
    if (flags.includes('s')) dotAll = true;
    if (flags.includes('m')) multiline = true;
  }
  let body = pattern
    .replace(/\\Q([\s\S]*?)\\E/g, (whole, literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .replace(/\\A/g, '^')
    .replace(/\\z/g, '$')
    .replace(/\(\?P<[A-Za-z0-9_]+>/g, '(?:')
    .replace(/\(\?[imsU]*(?:-[imsU]*)?:/g, '(?:')
    .replace(/\(\?[imsU]*(?:-[imsU]*)?\)/g, '');
  return { body, flags: `${ci ? 'i' : ''}${dotAll ? 's' : ''}${multiline ? 'm' : ''}` };
}

function regexMatchesEveryTestName(raw, kind = 'node') {
  const pattern = stripWrappingQuotes(raw);
  if (pattern === '') return true;
  const samples = kind === 'go' ? GO_TEST_NAME_SAMPLES : JS_TEST_NAME_SAMPLES;
  // Primary check: approximate the pattern with JS RegExp and test it against
  // diverse non-empty test names. This catches scoped flags `(?s:.+)`,
  // wrapped/alternated dots `(?:a|.+)`, universal quantifiers `.{1,}`, `\w+`,
  // `\S+`, `..*`, etc., while `^$`, `\A\z` and `^a*$` do NOT match the
  // samples and therefore stay evidence instead of being over-excluded.
  try {
    const { body, flags } = approximateJsRegex(pattern);
    const re = new RegExp(body, flags);
    return samples.every((name) => re.test(name));
  } catch {
    // Fall through to the conservative syntactic fallback for RE2 syntax JS
    // cannot compile. Unknown syntax never claims universality by sample.
  }
  if (regexNullable(pattern)) return true;
  let core = pattern;
  // Inline global option groups do not consume input.
  while (/^\(\?[imsU-]+\)/.test(core)) core = core.replace(/^\(\?[imsU-]+\)/, '');
  core = core.replace(/^(?:\^|\\A)+/, '').replace(/(?:\\z|\$)+$/, '');
  const universal = new Set([
    '.', '.+', '.+?', '.*', '.*?',
    '[\\s\\S]', '[\\s\\S]+', '[\\d\\D]', '[\\d\\D]+', '[\\w\\W]', '[\\w\\W]+',
    '[^]', '[^]*', '[^]+', '[^]*?', '[^]+?',
    '(?s:.)', '(?s:.)+', '(?s:.)*',
  ]);
  return universal.has(core);
}

// `go test -run` takes a regular expression matched against test names. `^$`
// can only match the empty name, which is never a test: the command exits 0
// having run nothing. Only syntactically-never-matching patterns are treated
// as no-ops; selectors that happen to match nothing in a given tree (for
// example `-run TestDoesNotExist`) cannot be known statically and stay real
// evidence.
// Patterns that can only match the empty string; Go test names are never
// empty. This is a syntactic list of common spellings, not a regex prover.
const GO_RUN_NEVER = new Set(['^$', '^\\z', '\\A\\z', '\\A$', '^\\s*$']);

function goRunSelectsNothing(raw) {
  return GO_RUN_NEVER.has(stripWrappingQuotes(raw));
}

// `go test -skip` skips every test name a pattern matches. These patterns
// match every possible non-empty test name.
function goSkipSkipsEverything(raw) {
  return regexMatchesEveryTestName(raw, 'go');
}

function goTestsDoNotRun(segment) {
  let runValue;
  for (const match of segment.matchAll(/(?:^|\s)['"]?--?(?:test\.)?run['"]?(?:=|\s+)(?:'([^']*)'|"([^"]*)"|(\S+))/g)) {
    runValue = match[1] ?? match[2] ?? match[3];
  }
  // Go's flag package keeps the last value for a repeated flag.
  if (runValue !== undefined && goRunSelectsNothing(runValue)) return true;
  let skipValue;
  for (const match of segment.matchAll(/(?:^|\s)['"]?--?(?:test\.)?skip['"]?(?:=|\s+)(?:'([^']*)'|"([^"]*)"|(\S+))/g)) {
    skipValue = match[1] ?? match[2] ?? match[3];
  }
  if (skipValue !== undefined && goSkipSkipsEverything(skipValue)) return true;
  const counts = [...segment.matchAll(/(?:^|\s)['"]?--?count['"]?(?:=|\s+)(\d+)(?=\s|$)/g)];
  return counts.length > 0 && Number(counts[counts.length - 1][1]) === 0;
}

// Maven's `-DskipTests` / `-Dmaven.test.skip` make `mvn test` succeed without
// running tests. Property names are case-sensitive. Maven's boolean converter
// treats false/0/no/off/empty as false (tests really run), so those explicit
// values do not deny evidence. Failure masks (`-fn`, `--fail-never`,
// `-Dmaven.test.failure.ignore`) turn failing tests into exit 0 and are
// equally non-evidence.
function mvnSkipsTests(segment) {
  for (const match of segment.matchAll(/(?:^|\s)-D(?:skipTests|maven\.test\.skip(?:\.exec)?|maven\.test\.failure\.ignore|testFailureIgnore)(?:=\s*([^\s]*))?(?=\s|$)/g)) {
    const value = match[1];
    if (value === undefined || !['', 'false', '0', 'no', 'off'].includes(value.toLowerCase())) return true;
  }
  return /(?:^|\s)(?:-fn|--fail-never)(?=\s|$)/.test(segment);
}

// Gradle's `-x <task>` / `--exclude-task <task>` removes a task from the plan;
// excluding the very task that was recognised means it did not run. The task
// is the captured word for specific rules, or the label for the generic
// fallback (which only recognises the word `test`).
function gradleExcludesOwnTask(segment, task) {
  if (typeof task !== 'string' || !task) return false;
  const normalize = (value) => value.replace(/^:+/, '').toLowerCase();
  const target = normalize(task);
  for (const match of segment.matchAll(/(?:^|\s)(?:-x|--exclude-task)(?:=|\s+)\s*([\w:-]+)|(?:^|\s)-x([A-Za-z][\w:-]*)/g)) {
    if (normalize(match[1] ?? match[2]) === target) return true;
  }
  return false;
}

const DRY_RUN_FLAG = /(?:^|\s)["']?--dry-?run["']?(?:=\S+)?(?=\s|$)/i;

// npm's own `--dry-run` before the script word does not stop npm from running
// that script (measured with npm 11: `npm --dry-run test` executes the test
// script). A dry-run flag after the script word is forwarded to whatever the
// script runs and may mean nothing executed, so only that position is treated
// as a no-op. When the script word cannot be located, stay conservative.
function npmForwardsDryRun(segment, rule) {
  const flag = DRY_RUN_FLAG.exec(segment);
  if (!flag) return false;
  const flagAt = flag.index + flag[0].indexOf('--');
  const word = rule.label === 'typecheck' ? '(?:typecheck|type-check)' : rule.label;
  const script = new RegExp(`(?:^|\\s)(?:run\\s+)?${word}(?=\\s|$)`, 'i').exec(segment);
  if (!script) return true;
  const scriptAt = script.index + script[0].search(/\S/);
  return flagAt > scriptAt;
}

// Runner-specific invocations that list sessions, create environments or
// select no tests. Kept beside the table because the same flags mean
// different things to other tools (for example `mvn -N`).
function runnerSkipsVerification(runner, segment, rule, match) {
  // All flag checks use the quote-normalised text: quoted phrases that merely
  // describe something (`--grep "runs with -w flag"`) were removed, while
  // quoted single-token flags (`"-N"`, `"-DskipTests"`, `"-x" "test"`) were
  // unquoted so they are still recognised as flags.
  const flags = stripQuotedDescriptions(segment);
  if (DRY_RUN_FLAG.test(flags) || /(?:^|\s)--dryrun(?:=\S+)?(?=\s|$)/i.test(flags)) {
    if (runner !== 'npm' || npmForwardsDryRun(flags, rule)) return true;
    // npm's own dry-run before the script word still executes the script;
    // fall through so `--if-present` and other runner checks still apply.
  }
  switch (runner) {
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      // A script that does not exist is silently skipped with exit 0.
      return /(?:^|\s)--if-present(?:=\s*(?!false(?:\s|$))\S+)?(?=\s|$)/.test(flags);
    case 'go':
      // `go test -n` prints the commands without running them.
      return rule.label === 'test' && (goTestsDoNotRun(flags) || /(?:^|\s)-n(?=\s|$)/.test(flags));
    case 'mvn':
      return rule.label === 'test' && mvnSkipsTests(flags);
    case 'gradle':
      // `-m` is Gradle's short `--dry-run` (long form handled above).
      if (/(?:^|\s)(?:-m|--continuous|-t)(?=\s|$)/.test(flags)) return true;
      return gradleExcludesOwnTask(flags, rule.task && match ? match[rule.task] : rule.label);
    case 'tox':
      // tox 4 subcommands `list`/`l` and `config`/`c` never run tests.
      if (/(?:^|[\s\\/])tox(?:\.(?:cmd|exe|bat))?\s+(?:list|l|config|c)(?=\s|$)/.test(flags)) return true;
      return /(?:^|\s)(?:-[A-Za-z]*[al][A-Za-z]*|--listenvs(?:-all)?|--showconfig|--notest|--devenv)(?=\s|=|$)/.test(flags);
    case 'nox':
      return /(?:^|\s)(?:-[A-Za-z]*l[A-Za-z]*|--list(?:-sessions)?)(?=\s|=|$)/.test(flags);
    case 'ctest':
      // Only exact `-N` is list mode (`-NV` really executes tests).
      return /(?:^|\s)(?:-N|--show-only(?:=\S+)?|--print-labels|--list-presets)(?=\s|$)/.test(flags);
    case 'vitest':
      if (/(?:^|[\s\\/])vitest(?:\.(?:cmd|exe|bat))?\s+(?:bench|typecheck)(?=\s|$)/.test(flags)) return true;
      return /(?:^|[\s\\/])vitest(?:\.(?:cmd|exe|bat))?\s+(?:run\s+)?list(?=\s|$)/.test(flags);
    case 'jest':
      return /(?:^|\s)--init(?=\s|$)/.test(flags);
    case 'phpunit':
      return /(?:^|\s)--list(?:-groups|-suites|-tests|-tests-xml)?(?=\s|$)/.test(flags);
    case 'node': {
      if (rule.label !== 'test') return false;
      if (/(?:^|\s)--test-only(?:=\s*(?!false(?:\s|$))\S+)?(?=\s|$)/.test(flags)) return true;
      for (const m of flags.matchAll(/--test-skip-pattern(?:=\s*|\s+)(?:'([^']*)'|"([^"]*)"|(\S+))/g)) {
        if (regexMatchesEveryTestName(m[1] ?? m[2] ?? m[3], 'node')) return true;
      }
      for (const m of flags.matchAll(/--test-name-pattern(?:=\s*|\s+)(?:'([^']*)'|"([^"]*)"|(\S+))/g)) {
        if (['^$', '^\\s*$', '^(?:)$'].includes(stripWrappingQuotes(m[1] ?? m[2] ?? m[3]))) return true;
      }
      return false;
    }
    case 'tsc':
    case 'vue-tsc':
    case 'svelte-check':
    case 'mocha':
      // Short watch flag for these tools. (jest's `-w` means maxWorkers and
      // vitest's short watch alias is not assumed here.)
      return /(?:^|\s)-w(?=\s|$)/.test(flags);
    case 'make':
      return /(?:^|\s)(?:-[nqtskiB]*[nqt][nqtskiB]*|--just-print|--recon|--question|--touch)(?=\s|$)/.test(flags);
    case 'just':
      return /(?:^|\s)-[nvq]*n[nvq]*(?=\s|$)/.test(flags);
    case 'eslint':
      return /(?:^|\s)(?:--fix|--no-error-on-unmatched-pattern)(?=\s|=|$)/.test(flags);
    case 'pylint':
    case 'flake8':
      return /(?:^|\s)--exit-zero(?=\s|$)/.test(flags);
    case 'hadolint':
      return /(?:^|\s)--no-fail(?=\s|$)/.test(flags);
    case 'golangci-lint':
      return /(?:^|\s)(?:--issues-exit-code(?:=|\s+)0+(?=\s|$)|--fix(?=\s|=|$))/.test(flags);
    case 'ruff':
      return /(?:^|\s)(?:--fix(?:-only)?|--add-noqa)(?=\s|=|$)/.test(flags);
    case 'oxlint':
      return /(?:^|\s)--fix(?:-suggestions|-dangerously)?(?=\s|$)/.test(flags);
    case 'biome':
      return /(?:^|\s)(?:--write|--apply(?:-unsafe|-safe)?)(?=\s|=|$)/.test(flags);
    case 'stylelint':
    case 'markdownlint':
    case 'swiftlint':
      return /(?:^|\s)--fix(?=\s|=|$)/.test(flags);
    case 'deno':
      return rule.label === 'lint' && /(?:^|\s)--fix(?=\s|=|$)/.test(flags);
    case 'rubocop':
      return /(?:^|\s)(?:-a|-A|--autocorrect(?:-all)?|--safe-auto-correct)(?=\s|$)/.test(flags);
    case 'ktlint':
      return /(?:^|\s)(?:-F|--format)(?=\s|=|$)/.test(flags);
    case 'cargo':
      return rule.label === 'lint' && /(?:^|\s)--fix(?=\s|=|$)/.test(flags);
    case 'prettier':
      // `--check` only judges formatting; a conflicting write flag means the
      // invocation may rewrite files instead of reporting a verdict.
      return /(?:^|\s)(?:--write|-w)(?=\s|$)/.test(flags);
    default:
      return false;
  }
}

// The recognition table. Every entry states a coarse class (one of the five
// fixed labels), a fixed runner token and an anchored pattern matched against
// one shell stage. The legacy recogniser only looks at the LAST top-level
// segment; 0.18.0 adds a narrow PowerShell-only layer (see
// pwshTrailingPipelineRule) that can read a runner from an earlier stage of a
// trailing pipeline when every later stage is a closed-set consuming filter.
// Commands that write files rather than judge them (prettier/black/isort/
// cargo fmt/ruff format without their check flag) are deliberately absent.
let verificationRuleCache;
function verificationRules() {
  if (verificationRuleCache) return verificationRuleCache;
  // Each segment must START with an optional environment-assignment prefix and
  // a known command. Wrappers are explicit; no substring/"contains test" rule.
  const pattern = (body, flags = 'i') => new RegExp(
    `^\\s*(?:[A-Za-z_][A-Za-z0-9_]*=\\S+\\s+)*${body}`,
    flags,
  );
  const pkg = '(npm|pnpm|yarn|bun)';
  const flag = '--?[A-Za-z0-9][A-Za-z0-9-]*(?:=\\S+)?';
  const end = '(?![\\w:-])';
  const pkgFlag = `(?:--filter\\s+\\S+|--workspace\\s+\\S+|-C\\s+\\S+|--dir\\s+\\S+|--prefix\\s+\\S+|--cwd\\s+\\S+|${flag})\\s+`;
  const argvFlag = `${flag}\\s+`;
  // Optional directory prefix of a binary, including Windows drive paths and
  // POSIX relative/absolute paths (./node_modules/.bin/jest, .venv/bin/pytest,
  // C:\Python312\python.exe). It never changes which binary name is required.
  const binPath = '(?:(?:[A-Za-z]:)?[\\\\/]?(?:[\\w.~-]+[\\\\/])*)';
  const exe = '(?:\\.(?:exe|cmd|bat))?';
  // npx/bunx flags that run a package binary: -y, --yes, --no-install, -q,
  // --quiet, --no, -p/--package <name>.
  const npxArgs = '(?:(?:-y|--yes|--no-install|--no|--quiet|-q)\\s+|(?:-p|--package)(?:\\s+|=)\\S+\\s+)';
  const execPrefix = `(?:(?:npx|bunx)(?:\\.cmd)?\\s+${npxArgs}*|(?:pnpm|yarn|bun)\\s+(?:exec|dlx)\\s+(?:--\\s+)?|npm\\s+exec\\s+(?:--\\s+)?|(?:pnpm|yarn|bun)\\s+)?`;
  const pyExe = `${binPath}(?:python(?:\\d+(?:\\.\\d+)?)?|py)(?:\\.exe)?(?:\\s+-\\d+(?:\\.\\d+)?)?`;
  const directPytest = `${binPath}pytest${exe}`;
  const pyRunner = `(?:${pyExe}\\s+-m\\s+(?:pytest|unittest)|${directPytest})`;
  const pyRunnerName = (match) => (/-m\s+unittest(?=\s|$)/.test(match[0]) ? 'unittest' : 'pytest');
  const pkgRunner = (match) => match[1].toLowerCase();
  const captureRunner = (match) => match[1].toLowerCase();
  const uvFlag = '(?:--frozen|--offline|--no-sync|--active|--locked|--no-project|--isolated|--extra\\s+\\S+|--with\\s+\\S+|--python\\s+\\S+|-p\\s+\\S+)';
  const gradleExe = `${binPath}(?:gradlew(?:\\.bat)?|gradle(?:\\.bat|\\.cmd)?)`;
  const mavenExe = `${binPath}(?:mvnw(?:\\.cmd|\\.bat)?|mvn(?:\\.cmd|\\.bat)?)`;
  const rules = [];
  const add = (label, runner, regex, extra = {}) => { rules.push({ label, runner, regex, ...extra }); };

  // npm / pnpm / yarn / bun scripts.
  add('test', pkgRunner, pattern(`${pkg}\\s+(?:${pkgFlag})*(?:run\\s+)?test${end}`));
  add('test', pkgRunner, pattern(`${pkg}\\s+workspaces\\s+run\\s+test${end}`));
  add('typecheck', pkgRunner, pattern(`${pkg}\\s+(?:${pkgFlag})*(?:run\\s+)?(?:typecheck|type-check)${end}`));
  add('lint', pkgRunner, pattern(`${pkg}\\s+(?:${pkgFlag})*(?:run\\s+)?lint${end}`));
  add('build', pkgRunner, pattern(`${pkg}\\s+(?:${pkgFlag})*(?:run\\s+)?build${end}`));
  add('check', pkgRunner, pattern(`${pkg}\\s+(?:${pkgFlag})*(?:run\\s+)?check${end}`));

  // Node built-ins and JS/TS test runners (optionally via npx/bunx/exec/dlx or
  // a local bin path).
  add('test', 'node', pattern('node\\s+--test(?![\\w-])'));
  add('check', 'node', pattern('node\\s+--check(?![\\w-])'));
  add('test', captureRunner, pattern(`${execPrefix}${binPath}(vitest|jest|mocha|ava)${exe}${end}`));
  add('test', 'playwright', pattern(`${execPrefix}${binPath}playwright\\s+test${end}`));
  add('test', 'cypress', pattern(`${execPrefix}${binPath}cypress\\s+run${end}`));

  // Python test runners and type checkers.
  add('test', captureRunner, pattern(`${pyExe}\\s+-m\\s+(pytest|unittest)${end}`));
  add('test', 'pytest', pattern(`${directPytest}${end}`));
  add('test', pyRunnerName, pattern(`uv\\s+run\\s+(?:(?:${uvFlag})\\s+)*${pyRunner}${end}`));
  add('test', pyRunnerName, pattern(`(?:poetry|pdm|pipenv)\\s+run\\s+${pyRunner}${end}`));
  add('test', 'hatch', pattern(`hatch\\s+run\\s+(?:test|pytest)${end}`));
  add('test', 'hatch', pattern(`hatch\\s+test${end}`));
  add('typecheck', captureRunner, pattern(`${pyExe}\\s+-m\\s+(mypy|pyright|basedpyright)${end}`));
  add('typecheck', captureRunner, pattern(`${binPath}(pyright|basedpyright|mypy|pytype)${exe}${end}`));
  add('typecheck', 'pyre', pattern(`${binPath}pyre${exe}\\s+check${end}`));
  add('test', 'tox', pattern(`${binPath}tox${exe}${end}`));
  add('test', 'nox', pattern(`${binPath}nox${exe}${end}`));

  // Go / Rust / .NET / Swift / Flutter / Zig.
  add('test', 'go', pattern(`go\\s+test${end}`));
  add('check', 'go', pattern(`go\\s+vet${end}`));
  add('build', 'go', pattern(`go\\s+build${end}`));
  add('test', 'cargo', pattern(`cargo\\s+test${end}`));
  add('check', 'cargo', pattern(`cargo\\s+check${end}`));
  add('lint', 'cargo', pattern(`cargo\\s+clippy${end}`));
  add('build', 'cargo', pattern(`cargo\\s+build${end}`));
  add('lint', 'cargo', pattern(`cargo\\s+fmt\\b(?:.*\\s)?--check(?=\\s|$)`));
  add('lint', 'rustfmt', pattern(`${binPath}rustfmt${exe}\\s+(?:.*\\s)?--check(?=\\s|$)`));
  add('test', 'dotnet', pattern(`dotnet\\s+test${end}`));
  add('build', 'dotnet', pattern(`dotnet\\s+build${end}`));
  add('test', 'swift', pattern(`swift\\s+test${end}`));
  add('build', 'swift', pattern(`swift\\s+build${end}`));
  add('test', 'flutter', pattern(`flutter\\s+test${end}`));
  add('test', 'zig', pattern(`zig\\s+build\\s+test${end}`));

  // JVM and generic task runners. The task name that was recognised is also
  // what `-x`/`--exclude-task` must not exclude (see gradleExcludesOwnTask).
  add('test', 'gradle', pattern(`${gradleExe}\\s+(?:(?:${argvFlag})|clean\\s+)*(test)${end}`), { task: 1 });
  add('build', 'gradle', pattern(`${gradleExe}\\s+(?:(?:${argvFlag})|clean\\s+)*(build|assemble)${end}`), { task: 1 });
  add('check', 'gradle', pattern(`${gradleExe}\\s+(?:(?:${argvFlag})|clean\\s+)*check${end}`));
  add('test', 'mvn', pattern(`${mavenExe}\\s+(?:(?:${argvFlag})|clean\\s+)*test${end}`));
  add('build', 'mvn', pattern(`${mavenExe}\\s+(?:(?:${argvFlag})|clean\\s+)*(?:package|verify|install|compile)${end}`));
  add('test', 'just', pattern(`just\\s+test${end}`));
  add('check', 'just', pattern(`just\\s+check${end}`));
  add('lint', 'just', pattern(`just\\s+lint${end}`));
  add('build', 'just', pattern(`just\\s+build${end}`));
  add('test', 'make', pattern(`make\\s+test${end}`));
  add('check', 'make', pattern(`make\\s+check${end}`));
  add('lint', 'make', pattern(`make\\s+lint${end}`));
  add('build', 'make', pattern(`make\\s+build${end}`));
  // Any runner that names a verification script by another language's task
  // word (mvnw, gradlew, make ...) still lands on one of these words.
  add('test', 'make', pattern(`make\\s+run\\s+test${end}`));
  add('test', captureRunner, pattern(`(go|cargo|dotnet|mvn|gradle|make)\\s+test${end}`));
  add('test', 'bazel', pattern(`(?:bazel|bazelisk)\\s+test${end}`));
  add('test', 'meson', pattern(`meson\\s+test${end}`));
  add('test', 'ctest', pattern(`${binPath}ctest${exe}${end}`));

  // Ruby / PHP / Elixir.
  add('test', 'rspec', pattern(`(?:bundle\\s+exec\\s+)?${binPath}rspec${exe}${end}`));
  add('test', 'rake', pattern(`(?:bundle\\s+exec\\s+)?${binPath}rake\\s+test${end}`));
  add('test', 'phpunit', pattern(`${binPath}phpunit${exe}${end}`));
  add('test', 'artisan', pattern(`${binPath}php(?:\\.exe)?\\s+artisan\\s+test${end}`));
  add('test', 'mix', pattern(`mix\\s+test${end}`));

  // TypeScript / JS / Python type checkers and linters.
  add('typecheck', captureRunner, pattern(`${execPrefix}${binPath}(tsc|vue-tsc|svelte-check)${exe}${end}`));
  add('lint', 'eslint', pattern(`${execPrefix}${binPath}eslint${exe}${end}`));
  add('lint', 'oxlint', pattern(`${execPrefix}${binPath}oxlint${exe}${end}`));
  add('lint', 'biome', pattern(`${execPrefix}${binPath}biome\\s+(?:check|lint|ci)${end}`));
  add('lint', 'ruff', pattern(`${execPrefix}${binPath}ruff${exe}\\s+check${end}`));
  add('lint', 'ruff', pattern(`${execPrefix}${binPath}ruff${exe}\\s+format\\s+--check(?=\\s|$)`));
  add('lint', 'pylint', pattern(`${execPrefix}${binPath}pylint${exe}${end}`));
  add('lint', 'flake8', pattern(`${execPrefix}${binPath}flake8${exe}${end}`));
  add('lint', 'black', pattern(`${execPrefix}${binPath}black${exe}\\s+(?:.*\\s)?--check(?=\\s|$)`));
  add('lint', 'black', pattern(`${pyExe}\\s+-m\\s+black\\s+(?:.*\\s)?--check(?=\\s|$)`));
  add('lint', 'isort', pattern(`${execPrefix}${binPath}isort${exe}\\s+(?:.*\\s)?(?:--check-only|--check|-c)(?=\\s|$)`));
  add('lint', 'golangci-lint', pattern(`${binPath}golangci-lint${exe}\\s+run${end}`));
  add('lint', 'rubocop', pattern(`(?:bundle\\s+exec\\s+)?${binPath}rubocop${exe}${end}`));
  add('lint', 'stylelint', pattern(`${execPrefix}${binPath}stylelint${exe}${end}`));
  add('lint', 'prettier', pattern(`${execPrefix}${binPath}prettier${exe}\\s+--check(?=\\s|$)`));
  add('lint', 'shellcheck', pattern(`${binPath}shellcheck${exe}${end}`));
  add('lint', 'hadolint', pattern(`${binPath}hadolint${exe}${end}`));
  add('lint', 'yamllint', pattern(`${binPath}yamllint${exe}${end}`));
  add('lint', 'markdownlint', pattern(`${execPrefix}${binPath}markdownlint(?:-cli2)?${exe}${end}`));
  add('lint', 'ktlint', pattern(`${binPath}ktlint${exe}${end}`));
  add('lint', 'swiftlint', pattern(`${binPath}swiftlint${exe}${end}`));
  add('lint', 'deno', pattern(`${execPrefix}${binPath}deno${exe}\\s+lint${end}`));
  add('test', 'deno', pattern(`${execPrefix}${binPath}deno${exe}\\s+test${end}`));
  add('check', 'deno', pattern(`deno\\s+check${end}`));
  add('check', 'git', pattern(`git\\s+diff\\s+--check${end}`));

  verificationRuleCache = rules;
  return rules;
}

// Match one stage against the closed runner table. Returns { label, runner }
// or undefined. Pure text; never inspects output.
function matchRunnerSegment(segment) {
  if (typeof segment !== 'string') return undefined;
  if (informationalInvocation(segment)) return undefined;
  for (const rule of verificationRules()) {
    const match = rule.regex.exec(segment);
    if (!match) continue;
    const runner = safeVerifyRunner(typeof rule.runner === 'function' ? rule.runner(match) : rule.runner);
    if (!runner) continue;
    if (runnerSkipsVerification(runner, segment, rule, match)) continue;
    return { label: rule.label, runner };
  }
  return undefined;
}

// Classify the last top-level segment of a shell command. Returns
// { label, runner } or undefined; never inspects output text.
// 0.18.0 guard: the old literal recogniser and the new trailing-
// pipeline layer must not guess across a PowerShell block comment. `<# ... #>`
// can hide quotes and alter what the pipeline actually is; e.g.
// `node --test fail.test.mjs 2>&1 <# ' #> | Select-Object -First 1 <# '#> | Out-String`
// really runs `... -First 1 | Out-String` and exits 0. Any `<#` outside a
// quote or line comment makes the command ineligible (conservative miss).
function pwshBlockCommentOutsideQuotes(command) {
  let quote;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") {
        if (command[index + 1] === "'") index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '`') index += 1;
      else if (char === '"' && command[index + 1] === '"') index += 1;
      else if (char === '"') quote = undefined;
      continue;
    }
    if (char === '`') {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '<' && command[index + 1] === '#') return true;
    // A line comment hides the rest of that line; only token-boundary '#'
    // starts one (foo#bar is literal text, so a later `<#` still counts).
    if (char === '#' && (index === 0 || /[\s;|&({]/.test(command[index - 1] || ''))) {
      const newline = command.indexOf('\n', index);
      if (newline === -1) return false;
      index = newline - 1;
    }
  }
  return false;
}

// PowerShell also treats typographic "smart" quotation marks (U+2018..U+201F)
// as quote delimiters. This scanner does not model them, and a smart quote
// containing `#` can hide a real pipeline or a real `exit 0` from it (e.g.
// `node --test fail… “a # b” | Select-Object -First 1` or
// `Set-Location ‘x # y’ ; exit 0`). Any command with one stays unknown; a
// legitimate pattern containing such a character is conservatively missed.
function pwshSmartQuotePresent(command) {
  return /[\u2018-\u201F]/.test(command);
}

// 0.18.0 guard: PowerShell evaluates parenthesised /
// subexpression constructs in arguments (`node --test fail "$(exit 0)"`,
// `$(exit 0)`, `@(exit 0)`, `(exit 0)`), and `exit` inside them ends the
// whole shell with 0 before the runner starts. A bare runner with such an
// argument would otherwise be recorded as pass(test). Outside single quotes
// reject `$(`/`@(` anywhere and any parenthesised expression. Unquoted braces
// are also executable in argument position (e.g. `@{x=. {exit 0}}`
// and `@{x={exit 0}.Invoke()}` both exit 0 before the runner); the only
// tolerated braces are a complete scriptblock whose entire content is the
// already-whitelisted `$_.property` / zero-argument method chain (`{ $_ }`,
// `{ $_.Trim() }`), skipped as an opaque safe unit. Inside double quotes
// reject `$(` (other parentheses/braces are literal there). Backtick escapes
// and line comments are honoured; single-quoted text is literal.
function pwshExecutableSubexpressionPresent(command) {
  let quote;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") {
        if (command[index + 1] === "'") index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '`') {
        index += 1;
        continue;
      }
      if (char === '"' && command[index + 1] === '"') {
        index += 1;
        continue;
      }
      if (char === '"') {
        quote = undefined;
        continue;
      }
      if (char === '$' && command[index + 1] === '(') return true;
      continue;
    }
    if (char === '`') {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /[\s;|&({]/.test(command[index - 1] || ''))) {
      const newline = command.indexOf('\n', index);
      if (newline === -1) return false;
      index = newline;
      continue;
    }
    if ((char === '$' || char === '@') && command[index + 1] === '(') return true;
    if (char === '{') {
      const end = command.indexOf('}', index + 1);
      if (end === -1) return true;
      const block = command.slice(index + 1, end);
      if (!/^\s*\$_(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\(\))?)*\s*$/.test(block)) return true;
      index = end;
      continue;
    }
    if (char === '}' || char === '(' || char === ')') return true;
  }
  return false;
}

// Legacy-only compatibility: harmless output-only statements before a runner
// (pre-existing tests use `echo ok | npm test` and an echoed line followed by
// a comment and newline). Only unadorned word-like literals are accepted, so
// stop-parsing `--%`, switches, subexpressions and redirections stay out.
function pwshLegacyEchoPrefix(text) {
  return /^(?:echo|Write-Output)\s+[A-Za-z0-9_ .]+$/i.test(text.trim());
}

function classifyVerification(command, tool = 'pwsh') {
  const powershell = tool !== 'bash';
  // Here-documents and PowerShell here-strings can contain arbitrary lines
  // that look like commands. We do not parse their bodies; miss instead of
  // turning quoted data into verification evidence.
  if (/<<-?\s*['"]?[^\s'"]/.test(command) || /@['"]\s*(?:\r?\n|$)/.test(command)) return undefined;
  if (powershell && (pwshBlockCommentOutsideQuotes(command) || pwshSmartQuotePresent(command) || pwshExecutableSubexpressionPresent(command))) return undefined;
  const trimmed = command.trim();
  if (!trimmed || /[&|]$/.test(trimmed)) return undefined;
  if (powershell) {
    // The last top-level statement is still the only one whose runner may be
    // credited, but earlier statements must not be able to exit the shell
    // first (`exit 0; npm test`, `throw …; npm test`). Apply the same closed
    // literal-prefix language as the pipeline layer (this also covers earlier
    // prefix attempts). A conditional/pipe/background operator before the final
    // statement is also rejected.
    const parts = pwshCommandParts(command).filter((part) => part.text.trim() !== '');
    if (parts.length === 0) return undefined;
    const last = parts[parts.length - 1];
    if (!['start', ';', '\n', '\r', '|'].includes(last.op)) return undefined;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const part = parts[index];
      if (!['start', ';', '\n', '\r', '|'].includes(part.op)) return undefined;
      const text = part.text.trim();
      // Historical legacy behaviour credits the last pipe segment; keep that
      // literal contract (runner/filter stages only), while rejecting any
      // earlier arbitrary command such as `exit 0`, `throw`, a conditional
      // block, or an unknown stage.
      if (!pwshSafePrefixStatement(part.text) && !matchRunnerSegment(text) && !pwshFilterConsumesAll(text) && !pwshLegacyEchoPrefix(text)) return undefined;
    }
    return matchRunnerSegment(last.text);
  }
  const segments = shellSegments(command, powershell);
  if (segments.length === 0) return undefined;
  // Only the LAST segment's exit status is direct evidence for the shell
  // call. Earlier segments (npm test; echo ok, npm test | tail, npm test || true)
  // can fail while the overall call exits 0, so they are not used as proof.
  // 0.18.0's structured PowerShell pipeline layer is separate and additive.
  return matchRunnerSegment(segments[segments.length - 1]);
}

// ---------- 0.18.0: PowerShell trailing-pipeline layer ---------------------
// Recognise a runner stage by its characteristic command shape instead of
// one literal surface spelling, while keeping false positives in mind. Here
// that signature is a recognised runner stage that still governs the process's
// structured exit status. The layer is additive and conservative:
//   * only pwsh (a POSIX `bash` pipeline hides the runner's exit code);
//   * only when the WHOLE command ends in that pipeline. A trailing statement
//     such as `; "exit=$LASTEXITCODE"` or `$out = npm test ...; ...` makes the
//     shell exit 0 even after a failing runner (verified live on DSH), so
//     those forms stay unrecognised;
//   * only stages after the last recognised runner that are a closed set of
//     PowerShell cmdlets proven to consume the whole upstream stream. Early
//     terminating shapes (`Select-Object -First/-Index`, `Select-String
//     -Quiet/-List`, arbitrary script blocks) are rejected because they can
//     cut the pipeline short and turn a failing runner into exit 0;
//   * the caller (observeVerify) still requires a structured foreground
//     outcome; without one a classified command is ignored, never counted.

// Top-level split that also records which operator preceded each part:
// 'start' | ';' | '|' | '||' | '&' | '&&' | '\n' | '\r'. Quoting rules mirror
// shellSegments(..., powershell=true). Empty parts are kept so a malformed
// `a | | b` cannot be mistaken for a clean pipeline.
function pwshCommandParts(command) {
  const parts = [];
  let start = 0;
  let quote;
  let previousOp = 'start';
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") {
        if (command[index + 1] === "'") index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (char === '`') index += 1;
      else if (char === '"' && command[index + 1] === '"') index += 1;
      else if (char === '"') quote = undefined;
      continue;
    }
    if (char === '`') {
      index += 1;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '#' && (index === start || /\s/.test(command[index - 1] || ''))) {
      parts.push({ text: command.slice(start, index), op: previousOp });
      const newline = command.indexOf('\n', index);
      if (newline === -1) return parts;
      start = newline + 1;
      previousOp = '\n';
      index = newline;
    } else if (char === '&' && (command[index - 1] === '>' || command[index + 1] === '>')) {
      continue;
    } else if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '\r') {
      let op = char;
      if ((char === '|' || char === '&') && command[index + 1] === char) {
        op = char + char;
        index += 1;
      }
      parts.push({ text: command.slice(start, index + 1 - op.length), op: previousOp });
      previousOp = op;
      start = index + 1;
    }
  }
  parts.push({ text: command.slice(start), op: previousOp });
  return parts;
}

// Select-String arguments: a closed grammar verified against real pwsh 7.7.1
// (0.18.0). Only `-Pattern <quoted literal>` with an optional
// `-Context <before>,<after>` is accepted, in either order. Every other token
// (including abbreviated switches such as -Quie/-Li, -Path, -Quiet:0, -Raw,
// -SimpleMatch, positional patterns, arrays) is rejected: they were not
// needed for the natural-history corpus, and rejecting them removes the
// parameter-binding failures that previously turned a passing runner into a
// sticky fail. Quoted spans are consumed as whole tokens; `$(...)` inside a
// double-quoted pattern is refused.
function selectStringArgumentsConsumeAll(raw) {
  const tokens = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index])) index += 1;
    if (index >= raw.length) break;
    const quote = raw[index];
    if (quote === "'" || quote === '"') {
      index += 1;
      let closed = false;
      let chars = 0;
      while (index < raw.length) {
        const char = raw[index];
        if (quote === "'") {
          if (char === "'") {
            if (raw[index + 1] === "'") {
              chars += 1;
              index += 2;
              continue;
            }
            index += 1;
            closed = true;
            break;
          }
          chars += 1;
          index += 1;
          continue;
        }
        if (char === '`') {
          if (index + 1 >= raw.length) return false;
          chars += 1;
          index += 2;
          continue;
        }
        if (char === '"' && raw[index + 1] === '"') {
          chars += 1;
          index += 2;
          continue;
        }
        if (char === '"') {
          index += 1;
          closed = true;
          break;
        }
        if (char === '$' && raw[index + 1] === '(') return false;
        chars += 1;
        index += 1;
      }
      if (!closed) return false;
      tokens.push({ kind: 'string', empty: chars === 0 });
      continue;
    }
    if (quote === '`') return false;
    const start = index;
    while (index < raw.length && !/\s/.test(raw[index])) {
      if (/[;|&<>(){}$`'"]/.test(raw[index])) return false;
      index += 1;
    }
    const word = raw.slice(start, index);
    if (!/^[A-Za-z0-9_.,:=+*?^\\/\-\[\]]+$/.test(word)) return false;
    tokens.push({ kind: 'word', text: word });
  }
  let pattern = false;
  let context = false;
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.kind !== 'word') return false;
    const name = token.text.toLowerCase();
    if (name === '-pattern') {
      if (pattern) return false;
      const value = tokens[at + 1];
      if (!value || value.kind !== 'string' || value.empty) return false;
      pattern = true;
      at += 1;
      continue;
    }
    if (name === '-context') {
      if (context) return false;
      const value = tokens[at + 1];
      if (!value || value.kind !== 'word' || !/^\d{1,10},\d{1,10}$/.test(value.text)) return false;
      const [before, after] = value.text.split(',').map(Number);
      // PowerShell validates Int32, but values near Int32.MaxValue fail at
      // runtime with "Array dimensions exceeded supported range", turning a
      // passing runner into sticky fail(test).
      // Keep a small measured-safe ceiling; real corpus contexts are ≤ 14.
      if (before > 1000 || after > 1000) return false;
      context = true;
      at += 1;
      continue;
    }
    return false;
  }
  return pattern;
}

// Out-String: only the parameter-set combinations that real pwsh accepts and
// that consume all input. `-Stream -NoNewline` together is a binding error
// (it would make a passing runner exit 1), so it is rejected, as are duplicate
// switches, widths outside Int32, and width 1 (below the cmdlet minimum).
function outStringArgumentsConsumeAll(raw) {
  const text = String(raw || '').trim();
  if (!text) return true;
  const tokens = text.split(/\s+/);
  let width = false;
  let stream = false;
  let noNewline = false;
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (/^-Width$/i.test(token)) {
      if (width) return false;
      const value = tokens[at + 1];
      if (!value || !/^\d{1,10}$/.test(value)) return false;
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n < 2 || n > 2147483647) return false;
      width = true;
      at += 1;
      continue;
    }
    if (/^-Stream$/i.test(token)) {
      if (stream) return false;
      stream = true;
      continue;
    }
    if (/^-NoNewline$/i.test(token)) {
      if (noNewline) return false;
      noNewline = true;
      continue;
    }
    return false;
  }
  return !(stream && noNewline);
}

// Closed set of PowerShell stages that read their whole upstream pipeline and
// cannot reset the native exit code (they are cmdlets, not native programs).
function pwshFilterConsumesAll(stage) {
  const text = String(stage || '').trim();
  if (!text) return false;
  const script = /^(ForEach-Object|Where-Object)(?:\s+([\s\S]*))?$/i.exec(text);
  if (script) {
    // Only a bare $_ or a chain of parameterless property/method accesses:
    // { $_ }, { $_.Line }, { $_.Trim() }, { $_.Line.Trim() }.
    // No operators, arguments, assignments, break/return/exit or nested calls.
    return /^\{\s*\$_(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\(\))?)*\s*\}$/.test((script[2] || '').trim());
  }
  let match = /^Select-Object(?:\s+([\s\S]*))?$/i.exec(text);
  if (match) {
    // -Last N must read every upstream object. -First/-Index/-Skip combos may
    // stop upstream early (live probe: a failing node behind
    // `Select-Object -First 1` yielded exit 0), so only the exact -Last N
    // spelling is accepted, with N in PowerShell's Int32 range.
    const last = /^-Last\s+([1-9]\d{0,9})$/i.exec((match[1] || '').trim());
    return Boolean(last) && Number(last[1]) <= 2147483647;
  }
  match = /^Out-String(?:\s+([\s\S]*))?$/i.exec(text);
  if (match) return outStringArgumentsConsumeAll(match[1] || '');
  match = /^Select-String(?:\s+([\s\S]*))?$/i.exec(text);
  if (match) return selectStringArgumentsConsumeAll(match[1] || '');
  return false;
}

// A prefix statement before the trailing pipeline must not be able to exit
// the shell before the runner ever runs (`exit 0; runner | ...` would
// otherwise be recorded as a pass). Only a small literal prefix language is
// accepted: env-literal assignment, literal location change, `node --version`.
// Anything else (conditions, blocks, throw/return/exit, arbitrary pipelines,
// profiles/functions/aliases, `-ErrorAction Stop`, variable captures) is
// rejected; the cost is a conservative miss.
function pwshSafePrefixStatement(statement) {
  const text = String(statement || '').trim();
  if (!text) return true;
  // Bare values must be numeric literals only. In PowerShell `$env:X=exit`
  // runs the command `exit` (ending the shell with 0 before the runner runs),
  // and `$env:X=abc` runs/fails command `abc`.
  // Quoted strings are literals; a bare word is not.
  if (/^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:'(?:[^']|'')*'|"[^"$`]*"|\d+)$/.test(text)) return true;
  const location = /^(?:Set-Location|cd|Push-Location)\s+(?:(?:-LiteralPath|-Path)\s+)?(.+)$/i.exec(text);
  if (location) {
    const target = location[1].trim();
    if (target.startsWith('-')) return false;
    return /^(?:'(?:[^']|'')*'|"[^"$`]*"|[^\s'"$`;|&<>(){}]+)$/.test(target);
  }
  if (/^node\s+(?:--version|-v)$/i.test(text)) return true;
  return false;
}

// If the whole command ends in a PowerShell pipeline, find the last stage
// that is a recognised verification runner and require every later stage to
// be a consuming filter. Returns { label, runner } or undefined.
function pwshTrailingPipelineRule(command) {
  if (pwshBlockCommentOutsideQuotes(command) || pwshSmartQuotePresent(command) || pwshExecutableSubexpressionPresent(command)) return undefined;
  if (/<<-?\s*['"]?[^\s'"]/.test(command) || /@['"]\s*(?:\r?\n|$)/.test(command)) return undefined;
  const parts = pwshCommandParts(command).filter((part) => part.text.trim() !== '' || part.op === '|');
  if (parts.length < 2) return undefined;
  const last = parts[parts.length - 1];
  if (!last.text.trim()) return undefined;
  let first = parts.length - 1;
  while (first > 0 && parts[first].op === '|') first -= 1;
  if (first === parts.length - 1) return undefined;
  // Conditional / background prefixes (`cd x && npm test | ...`,
  // `a || npm test | ...`, `a & npm test | ...`) may skip the runner while
  // still producing a non-zero shell exit; reject them. An unconditional
  // statement boundary or the start of the command is fine.
  if (!['start', ';', '\n', '\r'].includes(parts[first].op)) return undefined;
  // Every statement before the trailing pipeline must be in the closed,
  // literal prefix language; a pipe/&&/||/& inside the prefix is rejected.
  for (let index = 0; index < first; index += 1) {
    const part = parts[index];
    if (!['start', ';', '\n', '\r'].includes(part.op)) return undefined;
    if (!pwshSafePrefixStatement(part.text)) return undefined;
  }
  // The runner must be the FIRST stage of the trailing pipeline and the ONLY
  // recognisable runner in it. Real pwsh 7.7.1 exits non-zero when any native
  // in the pipeline fails, so with several runners (or an unknown upstream
  // native) a non-zero exit cannot be attributed to the last runner; those
  // shapes stay unknown. A runner in the final stage is the legacy literal
  // case, not this layer.
  let runnerIndex = -1;
  let runnerRule;
  for (let index = first; index < parts.length; index += 1) {
    const rule = matchRunnerSegment(parts[index].text);
    if (!rule) continue;
    if (runnerIndex !== -1) return undefined;
    runnerIndex = index;
    runnerRule = rule;
  }
  if (runnerIndex < 0 || runnerIndex === parts.length - 1) return undefined;
  if (runnerIndex !== first) return undefined;
  for (let index = runnerIndex + 1; index < parts.length; index += 1) {
    if (!pwshFilterConsumesAll(parts[index].text)) return undefined;
  }
  return runnerRule;
}

function commandLabel(command, tool = 'pwsh') {
  return classifyVerification(command, tool)?.label;
}

function extractVerifyRule(exec, options = {}) {
  if (!SHELL_TOOLS.has(exec?.name)) return undefined;
  const args = isObject(exec?.arguments) ? exec.arguments : undefined;
  if (typeof args?.command !== 'string' || args.run_in_background === true) return undefined;
  const literal = classifyVerification(args.command, exec.name);
  if (literal) return literal;
  if (options.structured === true && exec.name === 'pwsh') return pwshTrailingPipelineRule(args.command);
  return undefined;
}

// Legacy literal recogniser: last top-level segment only. Kept unchanged in
// meaning for callers that only have command text.
export function extractVerifyCommand(exec) {
  return extractVerifyRule(exec)?.label;
}

// 0.18.0: the label a pwsh call may be credited with IF the host returns a
// structured foreground outcome. Adds the trailing-pipeline gene layer on top
// of the literal recogniser; never used without structured exit evidence.
export function extractStructuredVerifyCommand(exec) {
  return extractVerifyRule(exec, { structured: true })?.label;
}

// Canonical spelling of a resolved directory for scope comparison: strip
// trailing separators from non-root directories so the same directory written
// as `packages/a`, `packages/a/`, `.\packages\a\` or an absolute path with or
// without a trailing separator shares one identity. Roots (`C:\`, `/`,
// `\\server\share\`) keep their separator.
function normalizeDirectory(directory) {
  if (typeof directory !== 'string' || !directory) return undefined;
  // Windows accepts both separators; canonicalise to backslashes first so
  // `C:/` and `C:\` (and mixed spellings) reach the same root form.
  let normalized = path.normalize(process.platform === 'win32' ? directory.replace(/\//g, '\\') : directory);
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && normalized.endsWith(path.sep)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

// In-memory identity of the verification invocation that actually ran: shell
// tool, effective work directory (explicit `workdir` resolved against the
// session cwd, or the session cwd itself) and the WHOLE command with only
// whitespace collapsed, hashed with SHA-256. Never displayed, logged or
// persisted; the hash is taken over the unredacted text so selectors such as
// `--grep token=alpha` and `--grep token=beta` stay distinct. Used only to
// decide whether a later pass reran the same invocation as an unresolved
// failure: earlier segments (`cd a;`, `export CI=1;`, `$env:X=...;`), the work
// directory, flags, filters, paths, runners and env prefixes all matter.
// `workdir` is used exactly as given (no trim): on POSIX a directory name may
// legitimately begin or end with a space, and trimming would merge two
// different directories into one identity. Omitted or empty means the session
// cwd.
function verificationScope(state, session, exec) {
  try {
    const args = isObject(exec?.arguments) ? exec.arguments : undefined;
    if (typeof args?.command !== 'string') return undefined;
    const trimmed = args.command.trim();
    if (!trimmed || /[&|]$/.test(trimmed)) return undefined;
    const normalized = trimmed.replace(/\s+/g, ' ');
    const cwd = safeCwd(state, session);
    const rawWorkdir = typeof args.workdir === 'string' && args.workdir.length > 0 ? args.workdir : undefined;
    let directory = cwd;
    if (rawWorkdir !== undefined) {
      directory = cwd && !path.isAbsolute(rawWorkdir) ? path.resolve(cwd, rawWorkdir) : path.normalize(rawWorkdir);
    } else if (directory) {
      directory = path.resolve(directory);
    }
    directory = normalizeDirectory(directory);
    if (directory && process.platform === 'win32') directory = directory.toLowerCase();
    const material = JSON.stringify([String(exec?.name || ''), directory || '', normalized]);
    return createHash('sha256').update(material, 'utf8').digest('hex');
  } catch {
    return undefined;
  }
}

function controlError(result) {
  return isControlError(result);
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
  // 0.18.0: literal final-segment recognition plus the structured PowerShell
  // trailing-pipeline layer. Either way the outcome below is taken ONLY from
  // the structured result envelope; a command without one is ignored.
  const rule = extractVerifyRule(exec, { structured: true });
  const label = rule?.label;
  if (!label || !state.config.verify) return undefined;
  if (result?.value?.kind === 'background' || exec?.arguments?.run_in_background === true) {
    return { kind: 'verify-ignored', label };
  }
  if (result?.isError === true && controlError(result)) return { kind: 'verify-ignored', label };
  const value = result?.value;
  const foreground = value && typeof value === 'object' && value.kind === 'foreground';
  // Only a real stop reason counts. Some host shapes carry `stopped: false`
  // or `null` on an ordinary completed run; treating mere property presence
  // as failure would turn exit 0 into a fake failure. A non-empty string (the
  // DSH shape) or boolean true still means the run did not complete.
  const stopped = value?.stopped;
  const wasStopped = typeof stopped === 'string' ? stopped.length > 0 : stopped === true;
  let failed;
  if (result?.isError === true) {
    failed = true;
  } else if (foreground) {
    // A foreground timeout/abort can carry exitCode null; it is still a
    // failed verification, not "no evidence".
    failed = value.exitCode !== 0 || value.timedOut === true || value.aborted === true || wasStopped;
  } else if (value && Number.isFinite(value.exitCode)) {
    failed = value.exitCode !== 0 || value.timedOut === true || value.aborted === true || wasStopped;
  } else {
    // A command without a foreground exit code is not evidence of a result.
    return { kind: 'verify-ignored', label };
  }
  const verify = {
    result: failed ? 'fail' : 'pass',
    label,
    // Coarse runner family from the fixed recognition table (npm, pytest,
    // tsc...). A closed token, never raw command text; absent on legacy
    // records. It tells the model which kind of invocation owns a failure
    // without storing or displaying the command, its arguments or its paths.
    ...(rule.runner ? { runner: rule.runner } : {}),
    scope: verificationScope(state, session, exec) || `label:${label}`,
    at: now,
    atCodeWrites: work.codeWrites,
    turnEpoch: work.turnEpoch || 0,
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
  verify.seq = (Number.isInteger(work.verifySeq) ? work.verifySeq : 0) + 1;
  work.verifySeq = verify.seq;
  // At most one unresolved failure per verification class (five fixed
  // classes) plus the single latest pass: bounded independently of how many
  // distinct commands run in a long session.
  if (!(work.verifyFails instanceof Map)) {
    // A work object created by an older module instance has no per-class map.
    // Migrate its unresolved failure before recording anything new so it is
    // not silently dropped by the first later observation. Legacy records
    // have no command scope; a later pass of the same class may clear them.
    const migrated = new Map();
    if (work.verify?.result === 'fail') migrated.set(String(work.verify.label || 'verify'), work.verify);
    work.verifyFails = migrated;
  }
  work.verify = verify;
  if (failed) {
    work.verifyFails.set(label, verify);
  } else {
    const unresolved = work.verifyFails.get(label);
    // Only a pass of the same normalised command clears that class's failure.
    // A different command of the same class (other flags, filter, runner,
    // path or env prefix) is new evidence but not proof the failed scope now
    // passes, so the failure and its evidence stay until rerun.
    if (unresolved && (unresolved.scope === undefined || unresolved.scope === verify.scope)) {
      work.verifyFails.delete(label);
    }
    work.verifyPass = verify;
  }
  work.lastAt = now;
  return {
    kind: 'verify',
    label,
    status: failed ? 'fail' : 'pass',
    ...(verify.tail ? { hasTail: true } : {}),
    ...(verify.diagnostics ? { diagnostics: verify.diagnosticCount } : {}),
  };
}

function textDigest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lintLoaded(state, display, abs, text, timeoutMs) {
  const kind = classifyLintKind(display);
  const options = {
    absPath: abs,
    jsCheck: state.config.jsCheck,
    syntaxCheck: state.syntaxCheck,
  };
  if (Number.isFinite(timeoutMs)) options.timeoutMs = timeoutMs;
  const result = lintContent(display, text, options);
  if (!result.supported) return { kind, lintStatus: 'unsupported', issues: [] };
  return { kind, lintStatus: result.skipped ? 'skipped' : 'checked', issues: result.issues };
}

function lintFor(state, display, abs) {
  const kind = classifyLintKind(display);
  if (!state.config.lint) return { kind, lintStatus: 'off', issues: [] };
  if (kind === 'other') return { kind, lintStatus: 'unsupported', issues: [] };
  if (!abs) return { kind, lintStatus: 'skipped', issues: [] };
  const read = readText(state, abs);
  if (!read.ok) return { kind, lintStatus: 'skipped', issues: [] };
  return {
    ...lintLoaded(state, display, abs, read.text),
    textHash: textDigest(read.text),
  };
}

// Map key for a tracked file. On case-insensitive Windows two spellings of
// the same path (src/app.js / src/App.js) must share one record: reuse an
// existing tracked key when it matches case-insensitively, otherwise take the
// on-disk casing via native realpath. Other platforms keep exact paths.
function fileKey(work, target) {
  const raw = target.abs || `rel:${target.display}`;
  if (process.platform !== 'win32' || !target.abs) return raw;
  const lower = raw.toLowerCase();
  for (const group of [work?.files, work?.retired]) {
    if (!(group instanceof Map)) continue;
    for (const existing of group.keys()) {
      if (typeof existing === 'string' && existing.toLowerCase() === lower) return existing;
    }
  }
  try {
    return fs.realpathSync.native(raw);
  } catch {
    return lower;
  }
}

function applyFileOps(state, work, session, ops, now) {
  let recorded = 0;
  for (const op of ops) {
    const target = resolveTarget(state, session, op.path);
    if (!target) continue;
    const key = fileKey(work, target);
    if (op.op === 'delete') {
      work.edits += 1;
      work.files.delete(key);
      if (work.retired instanceof Map) work.retired.delete(key);
      // Deleting code changes the code under test just like editing it.
      if (isCodeFile(target.display)) work.codeWrites += 1;
      work.lastAt = now;
      recorded += 1;
      continue;
    }
    if (typeof op.from === 'string' && op.from.trim()) {
      // Move: the source path no longer exists after this observed patch. Drop
      // its tracking instead of later reading it as a missing lint ghost, and
      // count removal of a code source as a change to the code under test.
      const source = resolveTarget(state, session, op.from);
      if (source) {
        const sourceKey = fileKey(work, source);
        work.files.delete(sourceKey);
        if (work.retired instanceof Map) work.retired.delete(sourceKey);
        if (isCodeFile(source.display)) work.codeWrites += 1;
      }
    }
    if (isDocumentFile(target.display) && work.turnCheck) work.turnCheck.docWrote = true;
    if (op.op === 'write') work.writes += 1;
    else work.edits += 1;
    if (isCodeFile(target.display)) work.codeWrites += 1;
    const linted = lintFor(state, target.display, target.abs);
    // Independent content witness for code under test. Lint's own textHash is
    // a cache key for JSON/JS parsing and is dropped while a JS parse is
    // deferred; this hash survives that and also covers code files the linter
    // does not understand (ts/py/go/...). It is only read when lint is on,
    // because refreshWorkLint is the only place that compares it later.
    let watchHash;
    if (state.config.lint && isCodeFile(target.display)) {
      watchHash = linted.textHash;
      if (!watchHash && target.abs) {
        const watchRead = readText(state, target.abs);
        if (watchRead.ok && typeof watchRead.text === 'string') watchHash = textDigest(watchRead.text);
      }
    }
    work.files.delete(key);
    if (work.retired instanceof Map) work.retired.delete(key);
    work.files.set(key, {
      display: target.display,
      abs: target.abs,
      kind: linted.kind,
      lintStatus: linted.lintStatus,
      issues: linted.issues,
      ...(linted.textHash ? { textHash: linted.textHash } : {}),
      ...(watchHash ? { watchHash } : {}),
      lastAt: now,
      lastOp: op.op,
    });
    while (work.files.size > state.config.maxFiles) {
      const [oldKey, old] = work.files.entries().next().value;
      work.files.delete(oldKey);
      // A file leaving the recent window must not take unresolved lint issues
      // with it. Retain the issue-bearing record separately, bounded, so the
      // card and finish debt still see it until it is resolved.
      if (old?.issues?.length > 0) {
        if (!(work.retired instanceof Map)) work.retired = new Map();
        work.retired.set(oldKey, old);
        while (work.retired.size > MAX_RETAINED_DEBT_FILES) {
          work.retired.delete(work.retired.keys().next().value);
        }
      }
    }
    work.lastAt = now;
    recorded += 1;
  }
  if (recorded > 0 && work.turnCheck) {
    work.turnCheck.writeEpoch = (work.turnCheck.writeEpoch || 0) + 1;
  }
  if (recorded > 0 && state.config.lint) {
    try { refreshWorkLint(state, work); } catch { /* keep the lint observed above */ }
  }
  return recorded;
}

function issuesEqual(left, right) {
  return JSON.stringify(left || []) === JSON.stringify(right || []);
}

/**
 * Re-lint tracked files from disk when their content changed outside an
 * observed write (formatter, shell edit, a later file satisfying a Markdown
 * link, external repair or breakage). Content-addressed for JSON/JSONL/JS so
 * unchanged files cost one read and no parser/subprocess; Markdown is always
 * re-evaluated because relative-link existence can change without its text
 * changing. A file that became unreadable/oversized/absent is marked skipped
 * instead of keeping a stale verdict. Retired debt-bearing files are refreshed
 * too: they leave the ledger once lint confirms no issue, but survive as
 * skipped/unconfirmed through a temporary oversize or I/O error (only an
 * explicit "missing" removes them). A previous skipped syntax result is never
 * cached by equal bytes. This reuses the same parse-only lint sensor; the only
 * subprocess is a bounded `node --check` for changed/skipped JS (at most
 * MAX_JS_CHECKS_PER_REFRESH entries, 300ms cumulative budget, 400ms per-check
 * timeout); deferred entries become skipped without a hash and retry later.
 * It never runs project tests or zhao_check, writes nothing and never changes
 * verify status.
 */
export function refreshWorkLint(state, work) {
  const summary = { read: 0, relinted: 0, updated: 0, cleared: 0, deferred: 0, external: 0 };
  if (!state?.config?.lint || !work) return summary;
  const visible = work.files instanceof Map ? work.files : new Map();
  const retired = work.retired instanceof Map ? work.retired : new Map();
  const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now() : Date.now());
  let jsChecks = 0;
  let jsMs = 0;
  // Returns undefined when nothing changed, otherwise
  // { entry, missing, external? }. `external` marks one observed transition of
  // a tracked code file's text on disk that was not an observed file write:
  // its content digest differs from the last witness, it reappeared after
  // being gone, or it disappeared. The caller counts each transition once.
  const refreshOne = (entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.abs !== 'string' || !entry.abs) return undefined;
    const lintable = !(entry.lintStatus === 'off' || entry.lintStatus === 'unsupported' || entry.kind === 'other');
    const watchCode = isCodeFile(entry.display);
    const watching = watchCode && (typeof entry.watchHash === 'string' || entry.gone === true);
    // Unsupported non-code files have nothing to refresh. Code files the
    // linter does not understand (ts/py/go/...) are still read for their
    // content witness only; they never gain a lint verdict from this.
    if (!lintable && !watching) return undefined;
    summary.read += 1;
    const read = readText(state, entry.abs);
    if (!read.ok || typeof read.text !== 'string') {
      const missing = read.reason === 'missing';
      if (!lintable) {
        if (!missing || entry.gone === true) return undefined;
        summary.updated += 1;
        return { entry: { ...entry, gone: true, watchHash: undefined }, missing: true, external: true };
      }
      if (missing) {
        // The file can no longer be read (deleted): do not keep asserting an
        // old verdict. Visible entries stay as skipped and a later successful
        // read re-lints them. A first disappearance of tracked code is also
        // one external change of the code under test; a repeat is not.
        if (entry.gone === true) {
          if (entry.lintStatus === 'skipped' && entry.textHash === undefined && !(entry.issues?.length > 0)) {
            return { entry, missing: true, external: false };
          }
          return {
            entry: { ...entry, lintStatus: 'skipped', issues: [], textHash: undefined, gone: true, ...(watchCode ? { watchHash: undefined } : {}) },
            missing: true,
            external: false,
          };
        }
        if (entry.issues?.length > 0) summary.cleared += 1;
        summary.updated += 1;
        return {
          entry: {
            ...entry,
            lintStatus: 'skipped',
            issues: [],
            textHash: undefined,
            gone: true,
            ...(watchCode ? { watchHash: undefined } : {}),
          },
          missing: true,
          external: watchCode,
        };
      }
      // Transient I/O error or temporary oversize: keep any previous witness
      // and lint status rules unchanged; it is not evidence the code changed.
      // Retired entries stay too unless the file is actually missing;
      // otherwise a transient failure would silently erase real debt forever.
      if (entry.lintStatus === 'skipped' && entry.textHash === undefined && !(entry.issues?.length > 0)) {
        return { entry, missing: false };
      }
      if (entry.issues?.length > 0) summary.cleared += 1;
      summary.updated += 1;
      return {
        entry: { ...entry, lintStatus: 'skipped', issues: [], textHash: undefined },
        missing: false,
      };
    }
    const digest = textDigest(read.text);
    const wasGone = entry.gone === true;
    const watchChanged = watchCode && ((typeof entry.watchHash === 'string' && entry.watchHash !== digest) || wasGone);
    const watchFields = watchCode ? { watchHash: digest, gone: false } : (wasGone ? { gone: false } : {});
    const watchUnchanged = watchCode ? (entry.watchHash === digest && !wasGone) : !wasGone;
    if (!lintable) {
      if (watchUnchanged) return undefined;
      summary.updated += 1;
      return { entry: { ...entry, ...watchFields }, missing: false, external: watchChanged };
    }
    const markdown = entry.kind === 'markdown';
    // A previous skipped syntax result is never cached by equal bytes: it may
    // have been a transient checker failure/timeout and deserves a retry.
    if (!markdown && entry.textHash === digest && entry.lintStatus !== 'skipped') {
      if (watchUnchanged) return undefined;
      return { entry: { ...entry, ...watchFields }, missing: false, external: watchChanged };
    }
    // Only a JS parse can start a subprocess. Bound both how many and how long
    // within one refresh; deferred entries are marked skipped (not ok/issues)
    // with no hash so a later refresh retries them. The independent content
    // witness is still refreshed here, so a deferred parse does not blind
    // external-change detection.
    const needsSubprocess = entry.kind === 'js' && state.config.jsCheck === true && !read.text.includes('\u0000');
    if (needsSubprocess && (jsChecks >= MAX_JS_CHECKS_PER_REFRESH || jsMs >= REFRESH_JS_TIME_BUDGET_MS)) {
      summary.deferred += 1;
      if (entry.lintStatus === 'skipped' && entry.textHash === undefined && !(entry.issues?.length > 0) && watchUnchanged) {
        return { entry, missing: false };
      }
      if (entry.issues?.length > 0) summary.cleared += 1;
      summary.updated += 1;
      return {
        entry: { ...entry, lintStatus: 'skipped', issues: [], textHash: undefined, ...watchFields },
        missing: false,
        external: watchChanged,
      };
    }
    summary.relinted += 1;
    let linted;
    if (needsSubprocess) {
      const started = nowMs();
      linted = lintLoaded(state, entry.display, entry.abs, read.text, REFRESH_JS_TIMEOUT_MS);
      jsMs += nowMs() - started;
      jsChecks += 1;
    } else {
      linted = lintLoaded(state, entry.display, entry.abs, read.text);
    }
    const hadIssues = entry.issues?.length > 0;
    const hasIssues = linted.issues.length > 0;
    if (hadIssues && !hasIssues) summary.cleared += 1;
    if (entry.textHash === digest && entry.lintStatus === linted.lintStatus
      && entry.kind === linted.kind && issuesEqual(entry.issues, linted.issues)) {
      if (watchUnchanged) return undefined;
      return { entry: { ...entry, ...watchFields }, missing: false, external: watchChanged };
    }
    summary.updated += 1;
    return {
      entry: { ...entry, kind: linted.kind, lintStatus: linted.lintStatus, issues: linted.issues, textHash: digest, ...watchFields },
      missing: false,
      external: watchChanged,
    };
  };
  const unconfirmed = (entry) => entry.lintStatus === 'skipped' && (
    entry.textHash === undefined || (entry.kind === 'js' && state.config.jsCheck === true)
  );
  const items = [];
  for (const [key, entry] of visible.entries()) items.push({ key, entry, retiredEntry: false });
  for (const [key, entry] of retired.entries()) items.push({ key, entry, retiredEntry: true });
  const cursor = Number.isInteger(work.refreshCursor) && work.refreshCursor >= 0 ? work.refreshCursor : 0;
  const start = items.length > 0 ? cursor % items.length : 0;
  // Rotate the starting point each refresh so JS entries that keep returning
  // skipped (or slow) cannot monopolise the small subprocess budget and starve
  // entries behind them forever. Every kind is still visited; the rotation only
  // decides who gets the limited JS parses first.
  work.refreshCursor = items.length > 0 ? (start + 1) % items.length : 0;
  try {
    for (let offset = 0; offset < items.length; offset += 1) {
      const { key, entry, retiredEntry } = items[(start + offset) % items.length];
      const result = refreshOne(entry);
      if (!result) continue;
      if (result.external === true) {
        summary.external += 1;
        // The observed code under test changed outside an observed file tool
        // (formatter, generator, external editor, shell delete...). Count it
        // exactly like an observed code write so an older verify=pass becomes
        // stale; a later verify snapshot taken after this refresh is current.
        work.codeWrites = (Number.isFinite(work.codeWrites) ? work.codeWrites : 0) + 1;
      }
      if (!retiredEntry) {
        if (visible.get(key) === entry) visible.set(key, result.entry);
        continue;
      }
      if (retired.get(key) !== entry) continue;
      if (result.missing) retired.delete(key);
      else if (result.entry.issues.length > 0 || unconfirmed(result.entry)) retired.set(key, result.entry);
      else retired.delete(key);
    }
  } catch { /* perception refresh is fail-open */ }
  return summary;
}

function isDocumentFile(display) {
  return /\.(?:md|tex)$/i.test(String(display || ''));
}

function checkToken(value) {
  if (typeof value !== 'string') return undefined;
  const token = value.trim().toLowerCase();
  return /^[a-z][a-z0-9_-]{0,23}$/.test(token) ? token : undefined;
}

// "Earlier" retains only explicit unfavorable verdicts plus inconclusive.
// Unexecuted job errors (error/err) stay visible in the current batch counts
// but are not retroactively labeled a check result. Pure computations,
// profile-only, weak/underdetermined/mixed evidence and plain ran are likewise
// not retained: calling them failures would overstate what the tool decided.
const ATTENTION_OUTCOMES = new Set([
  'fail', 'invalid', 'premises-contradiction', 'inconsistent',
  'ill_formed', 'unsupported', 'inconclusive',
]);

function attentionCountsOf(summary) {
  const counts = {};
  if (!summary) return counts;
  if (summary.mode === 'batch') {
    for (const [key, count] of Object.entries(summary.counts || {})) {
      if (ATTENTION_OUTCOMES.has(key) && Number.isInteger(count) && count > 0) {
        counts[key] = (counts[key] || 0) + count;
      }
    }
    return counts;
  }
  if (summary.status && ATTENTION_OUTCOMES.has(summary.status)) {
    counts[summary.status] = 1;
  }
  return counts;
}

function addEarlierAttention(turn, summary) {
  const add = attentionCountsOf(summary);
  if (Object.keys(add).length === 0) return;
  const earlier = { ...(turn.earlier || {}) };
  for (const [key, count] of Object.entries(add)) earlier[key] = (earlier[key] || 0) + count;
  turn.earlier = earlier;
}

function formatEarlier(earlier) {
  const entries = Object.entries(earlier || {}).filter(([, count]) => Number.isInteger(count) && count > 0);
  if (entries.length === 0) return '';
  // Explicit failures first, then inconclusive and other outcomes; bound to
  // three keys plus one aggregate so the suffix stays small even in a long turn.
  const priority = ['fail', 'invalid', 'premises-contradiction', 'inconsistent', 'ill_formed', 'unsupported', 'inconclusive'];
  const rank = (key) => {
    const index = priority.indexOf(key);
    return index === -1 ? priority.length : index;
  };
  entries.sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
  const shown = entries.slice(0, 3);
  if (entries.length > 3) {
    const rest = entries.slice(3).reduce((sum, [, count]) => sum + count, 0);
    shown.push(['other', rest]);
  }
  return ` earlier=${shown.map(([key, count]) => `${key}×${count}`).join(',')}`;
}

// Read only the structured result already returned by zhao_check. This never
// interprets free text or decides whether an answer is correct: an explicit
// top-level v.verdict is echoed (lower-cased), a literal v.passed boolean maps
// to pass/fail; everything else is "ran".
function summarizeCheckResult(value, execArgs) {
  const rawOp = isObject(value) && typeof value.op === 'string'
    ? value.op
    : (isObject(execArgs) && typeof execArgs.op === 'string' ? execArgs.op : undefined);
  const op = rawOp ? clip(rawOp, 24) : undefined;
  const feedback = normalizeFeedback(value?.feedback);
  if (feedback?.scope === 'single' && value?.ok === true) {
    return { executed: true, mode: 'single', status: feedback.outcome, op: clip(feedback.op, 24) };
  }
  if (feedback?.scope === 'batch' && Array.isArray(value?.results)) {
    if (feedback.executed === 0) return { executed: false, reason: 'no-job-executed' };
    return {
      executed: true,
      mode: 'batch',
      total: feedback.total,
      counts: { ...feedback.counts },
    };
  }
  // Older integrations may not expose result.value for a custom tool. A
  // non-error call without a structured failure is still an executed check.
  if (value === undefined || value === null || !isObject(value)) {
    return { executed: true, mode: 'single', status: 'ran', ...(op ? { op } : {}) };
  }
  if (Array.isArray(value.results)) {
    const counts = new Map();
    let ran = 0;
    for (const entry of value.results) {
      if (!entry || entry.ok !== true) {
        counts.set('err', (counts.get('err') || 0) + 1);
        continue;
      }
      ran += 1;
      const token = checkToken(entry.v?.verdict) || 'ran';
      counts.set(token, (counts.get(token) || 0) + 1);
    }
    if (ran === 0) return { executed: false, reason: 'no-job-executed' };
    return { executed: true, mode: 'batch', total: value.results.length, counts: Object.fromEntries(counts) };
  }
  if (value.ok === false) return { executed: false, reason: 'invocation-failed' };
  const explicitVerdict = checkToken(value.v?.verdict);
  // numeric:check uses a top-level boolean `passed` for caller-supplied
  // expectations. Echo it as pass/fail only when it is literally a boolean.
  const passedFlag = explicitVerdict === undefined && typeof value.v?.passed === 'boolean'
    ? (value.v.passed ? 'pass' : 'fail')
    : undefined;
  const verdict = explicitVerdict || passedFlag;
  return {
    executed: true,
    mode: 'single',
    status: verdict || 'ran',
    ...(op ? { op } : {}),
  };
}

function formatCheckCue(work, config, options = {}) {
  if (!config.checkHint) return '';
  const turn = work?.turnCheck;
  if (!turn) return '';
  const includeEarlier = options.includeEarlier !== false;
  const maxLength = Number.isInteger(options.maxLength) ? options.maxLength : Infinity;
  const last = turn.lastCheck;
  if (last) {
    const stale = (last.atEpoch || 0) < (turn.writeEpoch || 0);
    const prefix = stale ? 'prior:' : '';
    const suffix = includeEarlier ? formatEarlier(turn.earlier) : '';
    if (last.mode === 'batch') {
      const entries = Object.entries(last.counts || {});
      if (entries.length === 1) return `check=${prefix}${entries[0][0]}(jobs:${last.total})${suffix}`;
      const ordered = entries.sort((a, b) => {
        const aError = a[0] === 'err' || a[0] === 'error';
        const bError = b[0] === 'err' || b[0] === 'error';
        if (aError !== bError) return aError ? -1 : 1;
        return a[0].localeCompare(b[0]);
      });
      // Bound the batch cue itself: keep at most five distinct keys and fold
      // the rest into one aggregate. If the caller has even less room, reduce
      // the named keys while keeping a syntactically complete [..] list.
      const render = (limit) => {
        let shown;
        if (limit <= 0) {
          shown = [['other', last.total]];
        } else {
          shown = ordered.slice(0, limit);
          if (ordered.length > limit) {
            const rest = ordered.slice(limit).reduce((sum, [, count]) => sum + count, 0);
            shown.push(['other', rest]);
          }
        }
        return `check=${prefix}jobs:${last.total}[${shown.map(([key, count]) => `${key}=${count}`).join(',')}]${suffix}`;
      };
      let cue = render(5);
      for (let limit = 4; cue.length > maxLength && limit >= 0; limit -= 1) cue = render(limit);
      return cue;
    }
    if (last.status) return `check=${prefix}${last.status}${last.op ? `(${last.op})` : ''}${suffix}`;
  }
  if (turn.docWrote && !turn.checkUsed) return 'check=notrun';
  return '';
}

/**
 * Reset the per-turn check hint when a new turn begins. Only existing work
 * state is touched; a session that never wrote anything has nothing to reset.
 */
export function observeSessionEvent(state, session, event) {
  try {
    if (!event || event.type !== 'turn/start') return { kind: 'ignored' };
    const work = workFor(state, session, false);
    if (!work) return { kind: 'ignored' };
    work.turnEpoch = (work.turnEpoch || 0) + 1;
    work.turnCheck = { docWrote: false, checkUsed: false, lastCheck: undefined, writeEpoch: 0, earlier: undefined };
    return { kind: 'turn-start' };
  } catch {
    return { kind: 'ignored-error' };
  }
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
    if (exec?.name === 'zhao_check') {
      if (result?.isError === true) return { kind: 'check-error' };
      const summary = summarizeCheckResult(result?.value, exec?.arguments);
      // A malformed call or a failed invocation is not a check that ran.
      // Keep any document hint in place, just like an isError outcome.
      if (!summary.executed) return { kind: 'check-error' };
      if (work.turnCheck) {
        addEarlierAttention(work.turnCheck, work.turnCheck.lastCheck);
        work.turnCheck.checkUsed = true;
        work.turnCheck.lastCheck = { ...summary, atEpoch: work.turnCheck.writeEpoch || 0 };
      }
      return { kind: 'check', ...summary };
    }
    if (SHELL_TOOLS.has(exec.name)) {
      // Settle any pending on-disk code changes before snapshotting codeWrites
      // into a new verification record. Otherwise a formatter that ran before
      // this test would only be noticed at the next render and wrongly make a
      // test that ran after the formatter look stale. Bounded like every other
      // refresh (at most two parse-only JS checks; no project tests are run).
    if (state.config.verify && state.config.lint && extractStructuredVerifyCommand(exec)) {
        try { refreshWorkLint(state, work); } catch { /* observation stays fail-open */ }
      }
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

function byVerifySeqDesc(left, right) {
  return (right.seq ?? 0) - (left.seq ?? 0) || (right.at ?? 0) - (left.at ?? 0);
}

function safeVerifyLabel(label) {
  const token = String(label || 'verify').toLowerCase().replace(/[^a-z_-]/g, '').slice(0, 12);
  return token || 'verify';
}

// Aggregate the retained evidence. Any unresolved failure (at most one per
// class) wins over any pass; it is cleared only when the same normalised
// command passes later (see observeVerify). When nothing is failing, the most
// recently observed pass decides pass vs stale (code changed after it).
// `status` is display-only (prior: marks evidence from an earlier turn);
// `base` drives debt and is always pass|fail|stale|unknown.
function verifyView(work) {
  if (!work) return undefined;
  const unknown = { base: 'unknown', status: 'unknown', labels: [], primary: undefined, count: 0 };
  const stored = work.verifyFails instanceof Map ? [...work.verifyFails.values()] : [];
  // Defensive fallback for a work object created before verifyFails existed.
  const legacyFail = !(work.verifyFails instanceof Map) && work.verify?.result === 'fail' ? [work.verify] : [];
  const fails = [...stored, ...legacyFail]
    .filter((record) => record && typeof record === 'object' && record.result === 'fail')
    .sort(byVerifySeqDesc);
  if (fails.length > 0) {
    const primary = fails[0];
    const prior = (primary.turnEpoch ?? 0) < (work.turnEpoch || 0);
    const labels = [];
    for (const record of fails) {
      const label = safeVerifyLabel(record.label);
      if (!labels.includes(label)) labels.push(label);
    }
    return { base: 'fail', status: prior ? 'prior:fail' : 'fail', labels, primary, count: fails.length };
  }
  const primary = work.verifyPass?.result === 'pass'
    ? work.verifyPass
    : (!(work.verifyPass) && work.verify?.result === 'pass' ? work.verify : undefined);
  if (!primary) return work.codeWrites > 0 ? unknown : undefined;
  const labels = [safeVerifyLabel(primary.label)];
  if (work.codeWrites > primary.atCodeWrites) return { base: 'stale', status: 'stale', labels, primary, count: 0 };
  // A pass/fail observed before an observed turn/start boundary is retained as
  // history but is no longer presented as this turn's verification. Base status
  // still drives debt, so a prior pass never creates new finish-check reminders
  // and a prior fail remains unresolved debt.
  const prior = (primary.turnEpoch ?? 0) < (work.turnEpoch || 0);
  return { base: 'pass', status: prior ? 'prior:pass' : 'pass', labels, primary, count: 0 };
}

// Bounded display token: verify=pass(test), verify=prior:fail(test,lint),
// verify=stale(typecheck), verify=unknown. Labels are coarse verification
// classes, never raw command text; at most three failing classes are named.
function formatVerifyToken(view) {
  if (!view) return '';
  if (view.base === 'unknown') return 'verify=unknown';
  if (view.base === 'fail') {
    const shown = view.labels.slice(0, 3);
    const rest = view.labels.length - shown.length;
    return `verify=${view.status}(${shown.join(',')}${rest > 0 ? `,+${rest}` : ''})`;
  }
  return `verify=${view.status}(${view.labels[0] || 'verify'})`;
}

function verifyStatusOf(work) {
  return verifyView(work)?.base;
}

function lintStats(work) {
  let checked = 0;
  let skipped = 0;
  const issues = [];
  const groups = [work.files, work.retired].filter((group) => group instanceof Map);
  for (const group of groups) {
    for (const file of group.values()) {
      if (file.lintStatus === 'checked') checked += 1;
      else if (file.lintStatus === 'skipped') skipped += 1;
      for (const issue of file.issues || []) issues.push({ file, issue });
    }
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
  let checkCue = formatCheckCue(work, config);
  if (work.writes === 0 && work.edits === 0 && files.size === 0 && !work.verify && !checkCue) return '';
  const view = config.verify ? verifyView(work) : undefined;
  const coreParts = [];
  if (work.writes > 0) coreParts.push(`wrote=${work.writes}`);
  if (work.edits > 0) coreParts.push(`edited=${work.edits}`);
  if (config.verify) {
    const token = formatVerifyToken(view);
    if (token) coreParts.push(token);
  }
  let stats;
  if (config.lint) {
    stats = lintStats(work);
    if (stats.issues.length > 0) coreParts.push(`lint=issues:${stats.issues.length}`);
    else if (stats.checked > 0 && stats.skipped > 0) coreParts.push('lint=partial');
    else if (stats.checked > 0) coreParts.push('lint=ok');
    else if (stats.skipped > 0) coreParts.push('lint=skipped');
  }
  if (files.size > 0) coreParts.push(`files=${files.size}`);
  let headerParts = [...coreParts];
  if (files.size > 0) {
    const recent = [...files.values()].slice(-2).reverse().map((file) => clip(file.display, 32));
    headerParts.push(`recent=${recent.join(',')}`);
  }
  // A light "in the room" cue only: check=notrun until an executed zhao_check
  // is seen this turn; afterwards echo the last check's structured result
  // (or check=ran when it has no top-level verdict). It is not debt, never
  // blocks a write, never runs a check itself, and resets next turn.
  const headerLine = () => `[WORK] ${[...headerParts, ...(checkCue ? [checkCue] : [])].join(' ')}`;
  // Keep the first line syntactically intact under tight budgets. Shed only
  // optional detail, in order: earlier tally, recent file names, then named
  // batch-count keys. The current last result is the last thing to shrink.
  // Reserve one code unit for the trailing ellipsis when evidence lines follow.
  const headerBudget = Math.max(1, config.maxChars - 1);
  if (headerLine().length > headerBudget) {
    checkCue = formatCheckCue(work, config, { includeEarlier: false });
  }
  if (headerLine().length > headerBudget && files.size > 0) {
    headerParts = [...coreParts];
  }
  if (headerLine().length > headerBudget && checkCue) {
    const prefix = `[WORK] ${coreParts.join(' ')}`;
    const available = Math.max(0, headerBudget - prefix.length - 1);
    checkCue = formatCheckCue(work, config, { includeEarlier: false, maxLength: available });
    headerParts = [...coreParts];
  }
  const lines = [headerLine()];
  // Evidence always belongs to a still-unresolved failing class, not merely
  // to the most recent observation (which may be a pass in another class).
  const failed = config.verify && view?.base === 'fail' ? view.primary : undefined;
  if (failed) {
    const tail = failed.tail || '(no output captured)';
    // Runner attribution on failure only: a pass needs no retry hint. Legacy
    // records without a valid closed-vocabulary runner keep the old shape.
    const runner = safeVerifyRunner(failed.runner);
    lines.push(`[ERR] ${failed.label}${runner ? `(${runner})` : ''} exit=${failureExit(failed)}: ${tail}`);
  }
  if (failed?.diagnostics?.length > 0) {
    const total = Number.isInteger(failed.diagnosticCount)
      ? failed.diagnosticCount
      : failed.diagnostics.length;
    const listed = failed.diagnostics.slice(0, config.maxIssues);
    let line = `[DIAG] ${failed.label} count=${total} ${listed.map(formatDiagnostic).join('; ')}`;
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
  const view = config.verify ? verifyView(work) : undefined;
  if (view?.base === 'fail') {
    const verify = view.primary;
    parts.push(`v:${verify.label}:${verify.seq ?? ''}:${verify.at}:${verify.atCodeWrites}:${verify.exitCode ?? ''}:${verify.timedOut ? 1 : 0}:${verify.aborted ? 1 : 0}:${verify.diagnosticCount || 0}`);
  } else if (config.verify) {
    parts.push(`v:${view?.base || ''}:${work.codeWrites}`);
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
  try { refreshWorkLint(state, work); } catch { /* judge the stored lint if refresh fails */ }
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
    const offEvent = ctx.on('session/event', (session, event) => {
      try { observeSessionEvent(state, session, event); } catch { /* perception only; keep the feed fail-open */ }
    });
    if (typeof offEvent === 'function') disposers.push(offEvent);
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
        if (!work) return '';
        try { refreshWorkLint(state, work); } catch { /* keep the stored lint on refresh failure */ }
        return buildWorkContext(work, config);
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
