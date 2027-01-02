// Host-level Zhao immune reflex. It records repeated failing tool calls in
// session-local memory and blocks the next equivalent attempt after a small
// strike threshold. It has two signature precisions: every tool uses exact
// canonical arguments; a single-line pwsh/bash command additionally uses a
// shell-family signature that ignores horizontal whitespace outside quotes and
// the presentation-only `description` field when the syntax is unambiguous.
// Multi-line input, nested expansions inside double quotes, stop-parsing and
// other ambiguous forms fall back to the exact signature. Failures are observed
// through the final tool-result feed: either DSH marks the result isError, or a
// foreground pwsh/bash result carries a structured non-success exit status in
// `result.value` (real DSH reports a non-zero shell exit with isError:false).
// Blocking uses the pre-execute waterfall. Observed successful file mutations
// (write/edit/apply_patch/str_replace_editor writes, or a successful foreground
// shell command whose leading word is a recognized file/git/package mutator)
// invalidate shell scars as stale evidence. A separate, read-only behavior cue
// (0.16.0) counts recent failures across DIFFERENT signatures within a short
// window: when several failures pile up without any observed workspace
// progress, the ENV card may show a bounded `loop=stall(...)` hint. It never
// blocks, never changes scars, and stores only timestamps and signature keys.
// No disk, network, model call, or hidden state is involved; a restart clears
// both scars and behavior history.
import { createHash } from 'node:crypto';
import { presetMatches, presetResolver } from './preset.js';
import { CONTROL_ERROR_CODES, errorCodeOf as sharedErrorCodeOf } from './error-class.js';
import { registerScarSense } from './scar-sense.js';

export const name = 'zhao-immune';
export const inject = ['tools'];

export const SCAR_ERROR_CODE = 'ZHAO_SCAR_BLOCKED';
export const SCAR_TOOL = 'zhao_scar';
export const MAX_ARGS_CHARS = 32 * 1024;
export const SCAR_OPS = Object.freeze(['map', 'status', 'forgive']);
export const SHELL_TOOLS = Object.freeze(['pwsh', 'bash']);

const IGNORED_TOOLS = new Set([SCAR_TOOL]);
const SHELL_TOOL_SET = new Set(SHELL_TOOLS);
// The built-in tools whose successful result is direct evidence that workspace
// conditions changed. apply_patch input may exceed the 32 KiB fingerprint cap;
// it still counts here because mutation observation does not fingerprint args.
// Built-in DSH workspace mutators verified in the installed runtime: fs write/
// edit/apply_patch and str_replace_editor's writing commands. The document_*
// tools write only to the Office kit's private output store (render is a read),
// so they are NOT workspace mutations. terminal_send (persistent shell) and
// shell-driven edits are not included and remain documented gaps.
const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
const STR_REPLACE_MUTATING_COMMANDS = new Set(['create', 'str_replace', 'insert']);
const MAX_TRACKED_FORMS = 8;
// Cross-signature stall cue (0.16.0). Fixed engineering thresholds: a session
// that collects four or more counted failures from at least three different
// signatures within ten minutes, with no observed workspace progress in
// between, gets one read-only ENV line. History is bounded per session.
export const BEHAVIOR_WINDOW_MS = 10 * 60 * 1000;
export const BEHAVIOR_MIN_FAILURES = 4;
export const BEHAVIOR_MIN_DISTINCT = 3;
export const BEHAVIOR_MAX_EVENTS = 16;
// Shell-side mutation evidence. Recognition is lexical and deliberately
// under-inclusive: only the LEADING command word (plus, for a few programs, the
// first non-option subcommand word) is compared with fixed vocabularies. A hit
// only ever invalidates stale shell scars after a structured foreground exit 0;
// it can never arm, extend or create a scar, never clears a non-shell scar, and
// never treats a failure/control/incomplete result as success. Raw command text,
// paths and output are never stored or returned: the result is a fixed rule name.
const MAX_SHELL_WORD_CHARS = 64;
const MAX_SHELL_OPTION_TOKENS = 16;
const MAX_SHELL_VETO_TOKENS = 24;
const SHELL_WORD_DELIMITERS = new Set([';', '|', '&', '(', ')', '{', '}', '<', '>']);
const SHELL_MUTATION_FILE = 'file-command';
const SHELL_MUTATION_GIT = 'git-worktree';
const SHELL_MUTATION_PACKAGE = 'package-install';
const SHELL_FILE_COMMANDS = new Set([
  // PowerShell file-writing cmdlets (full names only; `sc` is excluded because
  // it collides with the Windows service-control executable).
  'set-content', 'add-content', 'clear-content', 'out-file', 'tee-object',
  'set-item', 'new-item', 'remove-item', 'move-item', 'copy-item', 'rename-item', 'clear-item',
  'set-itemproperty', 'new-itemproperty', 'remove-itemproperty', 'rename-itemproperty',
  'clear-itemproperty', 'export-csv', 'export-clixml', 'compress-archive', 'expand-archive',
  // PowerShell / cmd aliases that are also common file commands.
  'rm', 'ri', 'rmdir', 'rd', 'del', 'erase', 'mv', 'move', 'mi', 'cp', 'copy', 'cpi',
  'ni', 'ac', 'clc', 'rni', 'si', 'tee', 'md', 'ren', 'rp', 'sp', 'clp', 'robocopy', 'xcopy',
  // POSIX file / metadata commands.
  'mkdir', 'touch', 'truncate', 'dd', 'install', 'patch', 'ln', 'chmod', 'chown', 'chgrp',
  'shred', 'unlink', 'rsync', 'tar', 'unzip', 'zip',
]);
// Programs whose FIRST non-option word selects a mutating subcommand. Options
// are skipped lexically (including their values, which can only cause a
// harmless false positive, never a block). Read-only subcommands (git status,
// npm test, npm run ...) are intentionally absent.
const SHELL_SUBCOMMAND_MUTATORS = new Map([
  ['git', { rule: SHELL_MUTATION_GIT, words: new Set([
    'apply', 'am', 'checkout', 'switch', 'restore', 'reset', 'merge', 'rebase',
    'cherry-pick', 'revert', 'pull', 'stash', 'clean', 'rm', 'mv', 'init', 'clone',
  ]) }],
  ['npm', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'install', 'i', 'ci', 'uninstall', 'remove', 'rm', 'un', 'update', 'upgrade',
    'rebuild', 'dedupe', 'prune', 'link', 'unlink', 'init', 'add',
  ]) }],
  ['pnpm', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade',
    'link', 'unlink', 'prune', 'rebuild', 'init', 'ci',
  ]) }],
  ['yarn', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'install', 'add', 'remove', 'upgrade', 'up', 'link', 'unlink', 'init', 'dedupe', 'prune', 'rebuild',
  ]) }],
  ['pip', { rule: SHELL_MUTATION_PACKAGE, words: new Set(['install', 'uninstall', 'upgrade']) }],
  ['pip3', { rule: SHELL_MUTATION_PACKAGE, words: new Set(['install', 'uninstall', 'upgrade']) }],
  ['pipx', { rule: SHELL_MUTATION_PACKAGE, words: new Set(['install', 'uninstall', 'upgrade', 'upgrade-all']) }],
  ['poetry', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'add', 'remove', 'install', 'update', 'lock', 'init', 'new',
  ]) }],
  ['cargo', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'add', 'remove', 'install', 'uninstall', 'update', 'init', 'new', 'clean', 'vendor',
  ]) }],
  ['dotnet', { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'add', 'remove', 'new', 'restore', 'clean',
  ]) }],
]);
for (const name of ['apt', 'apt-get', 'dnf', 'yum', 'apk', 'brew']) {
  SHELL_SUBCOMMAND_MUTATORS.set(name, { rule: SHELL_MUTATION_PACKAGE, words: new Set([
    'install', 'remove', 'uninstall', 'upgrade', 'update', 'autoremove',
    'dist-upgrade', 'full-upgrade', 'add', 'purge', 'del', 'erase',
  ]) });
}
// Read-only intent markers that VETO an otherwise recognized mutation. They
// only ever turn a would-be invalidation into 0.14 fallback (fewer clears,
// never more blocking). Long markers are matched case-insensitively against a
// whole word; short clusters are matched against a small per-program letter
// set, case-sensitively (so `npm i -S pkg` is still recognized). This is a
// bounded lexical scan of the first simple command only (up to 24 words; it
// stops at a separator), not an option parser.
const SHELL_READONLY_FLAGS = new Set([
  '--dry-run', '--check', '--verify-no-changes', '--list', '--list-only', '--stat',
  '--numstat', '--shortstat', '--summary', '--simulate', '--just-print', '--recon',
  '--no-act', '--version', '--help', '-variable', '-whatif',
]);
const SHELL_SHORT_READONLY_LETTERS = new Map([
  ['git', 'n'],
  ['tar', 't'],
  ['unzip', 'lt'],
  ['zip', 's'],
  ['rsync', 'n'],
  ['apt', 's'],
  ['apt-get', 's'],
]);
// These failures are cancellations or policy/control outcomes, not evidence
// that the same tool call will fail again if retried.
const IGNORED_ERROR_CODES = new Set(CONTROL_ERROR_CODES);

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  presets: [],
  includeSubagents: false,
  mode: 'enforce',
  strikeThreshold: 2,
  cooldownMs: 120_000,
  ttlMs: 3_600_000,
  maxScars: 64,
  behaviorCue: true,
});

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
  if (!isObject(raw)) throw new TypeError('zhao-immune: config must be an object');
  const enabled = raw.enabled === undefined ? DEFAULT_CONFIG.enabled : raw.enabled;
  if (typeof enabled !== 'boolean') throw new TypeError('zhao-immune: enabled must be boolean');
  const presets = raw.presets === undefined ? [] : raw.presets;
  if (!Array.isArray(presets)
    || !presets.every((preset) => typeof preset === 'string' && preset.trim().length > 0)) {
    throw new TypeError('zhao-immune: presets must be an array of preset ids or "*" (empty follows the mounting mode)');
  }
  const includeSubagents = raw.includeSubagents === undefined
    ? DEFAULT_CONFIG.includeSubagents
    : raw.includeSubagents;
  if (!(typeof includeSubagents === 'boolean' || includeSubagents === 'perception')) {
    throw new TypeError('zhao-immune: includeSubagents must be boolean or "perception"');
  }
  const mode = raw.mode === undefined ? DEFAULT_CONFIG.mode : raw.mode;
  if (mode !== 'enforce' && mode !== 'observe') {
    throw new TypeError('zhao-immune: mode must be "enforce" or "observe"');
  }
  const strikeThreshold = raw.strikeThreshold === undefined
    ? DEFAULT_CONFIG.strikeThreshold
    : raw.strikeThreshold;
  if (!isIntegerInRange(strikeThreshold, 1, 10)) {
    throw new TypeError('zhao-immune: strikeThreshold must be an integer from 1 to 10');
  }
  const cooldownMs = raw.cooldownMs === undefined ? DEFAULT_CONFIG.cooldownMs : raw.cooldownMs;
  if (!isIntegerInRange(cooldownMs, 0, 86_400_000)) {
    throw new TypeError('zhao-immune: cooldownMs must be an integer from 0 to 86400000');
  }
  const ttlMs = raw.ttlMs === undefined ? DEFAULT_CONFIG.ttlMs : raw.ttlMs;
  if (!isIntegerInRange(ttlMs, 1_000, 7 * 86_400_000)) {
    throw new TypeError('zhao-immune: ttlMs must be an integer from 1000 to 604800000');
  }
  const maxScars = raw.maxScars === undefined ? DEFAULT_CONFIG.maxScars : raw.maxScars;
  if (!isIntegerInRange(maxScars, 1, 512)) {
    throw new TypeError('zhao-immune: maxScars must be an integer from 1 to 512');
  }
  const behaviorCue = raw.behaviorCue === undefined ? DEFAULT_CONFIG.behaviorCue : raw.behaviorCue;
  if (typeof behaviorCue !== 'boolean') {
    throw new TypeError('zhao-immune: behaviorCue must be boolean');
  }
  return {
    enabled,
    presets: [...new Set(presets.map((preset) => preset.trim()))],
    includeSubagents,
    mode,
    strikeThreshold,
    cooldownMs,
    ttlMs,
    maxScars,
    behaviorCue,
  };
}

// JSON with sorted object keys so equivalent argument objects share one scar.
function canonicalJson(value) {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean' || kind === 'number') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (kind === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return 'null';
}

function hashCall(name, args) {
  let serialized;
  try {
    serialized = canonicalJson(args);
  } catch {
    return undefined;
  }
  // Oversized arguments may contain large edits or secrets; do not fingerprint
  // them into a persistent-looking immune record.
  if (serialized.length > MAX_ARGS_CHARS) return undefined;
  return createHash('sha256')
    .update(`${name}\u0000${serialized}`)
    .digest('hex');
}

// Shell-family normalization is deliberately conservative. It only accepts a
// single-line pwsh/bash command in a subset of syntax that this small scanner
// can classify: ASCII quotes, escapes, and only verified token-start block
// comments. It folds horizontal whitespace outside those constructs (plus outer
// whitespace). Multi-line scripts, here-strings/here-documents, PowerShell's
// stop-parsing token `--%`, typographic PowerShell quotes, `${...}` expansions,
// bash extglob, and all unclassified constructs fall back to the exact key.
export function normalizeShellCommand(command, tool = 'pwsh') {
  if (typeof command !== 'string') return undefined;
  const powershell = tool !== 'bash';
  if (powershell && command.includes('--%')) return undefined;
  // pwsh 7.7 treats these typographic quotes as real string delimiters
  // (U+2018..U+201E observed); an ASCII-only scanner must not fold their spaces.
  if (powershell && /[\u2018-\u201F]/.test(command)) return undefined;
  // Bash parameter expansion and PowerShell braced variable names can contain
  // literal blanks/quoting of their own; do not attempt to tokenize them.
  if (command.includes('${')) return undefined;
  // Bash extglob patterns treat internal blanks as pattern text, not separators.
  if (!powershell && /[@?*+!]\(/.test(command)) return undefined;
  let out = '';
  let state = 'normal'; // normal | single | ansi (bash $'…') | double
  let pendingSpace = false;
  let lastEscaped = -1; // index of the last normal-state character escaped by ` or \
  const flushPendingSpace = () => {
    if (pendingSpace && out.length > 0) out += ' ';
    pendingSpace = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (state === 'single') {
      if (ch === '\r' || ch === '\n') return undefined;
      out += ch;
      if (ch === "'") state = 'normal';
      continue;
    }
    if (state === 'ansi') {
      if (ch === '\r' || ch === '\n') return undefined;
      if (ch === '\\') {
        out += ch;
        if (i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\r' || next === '\n') return undefined;
          out += next;
          i += 1;
        }
        continue;
      }
      out += ch;
      if (ch === "'") state = 'normal';
      continue;
    }
    if (state === 'double') {
      if (ch === '\r' || ch === '\n') return undefined;
      if ((!powershell && ch === '\\') || (powershell && ch === '`')) {
        out += ch;
        if (i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\r' || next === '\n') return undefined;
          out += next;
          i += 1;
        }
        continue;
      }
      // Inside expandable double quotes, a command/parameter substitution opens
      // its own quoting context in bash (backtick, $(, ${), and a subexpression
      // does so in PowerShell ($(). Nested quotes there can change which spaces
      // are significant, so keep the exact signature instead of guessing.
      if (!powershell && ch === '`') return undefined;
      if (ch === '$' && (command[i + 1] === '(' || (!powershell && command[i + 1] === '{'))) {
        return undefined;
      }
      out += ch;
      if (ch === '"') state = 'normal';
      continue;
    }

    // Normal state: only unquoted, unescaped horizontal whitespace is folded.
    if (ch === ' ' || ch === '\t') {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      // Scan the whole outer-whitespace run once (no per-newline slicing, so
      // a long run of leading newlines stays linear in the input length).
      let next = i;
      while (next < command.length && (command[next] === ' ' || command[next] === '\t'
        || command[next] === '\r' || command[next] === '\n')) next += 1;
      if (next === command.length) break; // trailing outer whitespace
      if (out.length === 0) {
        i = next - 1; // leading outer blank lines
        continue;
      }
      return undefined; // interior newline: multi-line command keeps exact signature
    }
    if (powershell && ch === '<' && command[i + 1] === '#') {
      // A single-line block comment is whitespace to PowerShell only at a
// verified token boundary (start, or UNESCAPED outer whitespace, `;`, or `|`).
      // Tight against a bareword or command name, `<#` is literal text:
      // `Write-Output a<#c#>b` prints a<#c#>b and `Write-Output<#note#> hi` is
      // an unknown command. Anything outside those boundaries falls back.
      const close = command.indexOf('#>', i + 2);
      if (close < 0) return undefined;
      // A separator produced by a PowerShell backtick escape is literal token
      // content, not a token boundary. Example (real pwsh): in
      //   Write-Output a` <#c#> b
      // the escaped space keeps the token open, so `<#c#>` is literal text.
      // Only an UNESCAPED outer whitespace/;/| before `<#` counts.
      const atBoundary = i === 0
        || (/[ \t\r\n;|]/.test(command[i - 1]) && i - 1 !== lastEscaped);
      if (!atBoundary) return undefined;
      const body = command.slice(i + 2, close);
      if (body.includes('\r') || body.includes('\n')) return undefined;
      if (out.length > 0) pendingSpace = true;
      i = close + 1;
      continue;
    }
    flushPendingSpace();
    if (ch === "'") {
      state = 'single';
      out += ch;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      out += ch;
      continue;
    }
    if (!powershell && ch === '$' && command[i + 1] === "'") {
      out += "$'";
      i += 1;
      state = 'ansi';
      continue;
    }
    if ((!powershell && ch === '\\') || (powershell && ch === '`')) {
      out += ch;
      if (i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '\r' || next === '\n') return undefined;
        out += next;
        i += 1;
        lastEscaped = i;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

// Returns the argument object used for the family signature, or undefined when
// the exact signature must be used. In the real DSH pwsh schema `description`
// is a required presentation field and is not executed; ignoring it for an
// eligible shell command prevents fresh wording from resetting the signature.
function shellFamilyArgs(exec) {
  try {
    if (!SHELL_TOOL_SET.has(exec?.name)) return undefined;
    const args = exec.arguments;
    if (!isObject(args) || typeof args.command !== 'string') return undefined;
    const command = normalizeShellCommand(args.command, exec.name);
    if (command === undefined) return undefined;
    const family = { ...args, command };
    delete family.description;
    return family;
  } catch {
    return undefined;
  }
}

function exactCallKeyOf(exec) {
  if (!exec || typeof exec.name !== 'string' || !exec.name) return undefined;
  if (exec.arguments === undefined) return undefined;
  return hashCall(exec.name, exec.arguments);
}

export function callKeyOf(exec) {
  if (!exec || typeof exec.name !== 'string' || !exec.name) return undefined;
  if (exec.arguments === undefined) return undefined;
  const family = shellFamilyArgs(exec);
  if (family === undefined) return hashCall(exec.name, exec.arguments);
  // The original oversized-argument refusal applies to the RAW arguments.
  // Normalization must not turn a huge padded shell call into a fingerprinted
  // one; only raw calls under the cap may use the family signature.
  let raw;
  try {
    raw = canonicalJson(exec.arguments);
  } catch {
    return undefined;
  }
  if (raw.length > MAX_ARGS_CHARS) return undefined;
  return hashCall(exec.name, family);
}

export function isShellFamilyCall(exec) {
  return shellFamilyArgs(exec) !== undefined;
}

function skipShellBlanks(command, start) {
  let index = start;
  while (index < command.length) {
    const ch = command[index];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') index += 1;
    else break;
  }
  return index;
}

// Read one leading word. Returns undefined at a delimiter/end (empty word) or
// when the word is longer than the small vocabulary could ever need.
function readShellWord(command, start) {
  let end = start;
  while (end < command.length) {
    const ch = command[end];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || SHELL_WORD_DELIMITERS.has(ch)) break;
    end += 1;
    if (end - start > MAX_SHELL_WORD_CHARS) return undefined;
  }
  if (end === start) return undefined;
  return { word: command.slice(start, end), next: end };
}

// Look for a bounded read-only intent marker in the first simple command after
// the leading word. A marker VETOES the mutation rule: the command falls back
// to 0.14 behavior (no invalidation), so this can only clear fewer shell scars.
// It stops at a separator or an oversized word and inspects at most
// MAX_SHELL_VETO_TOKENS words; quoted or option-value words are not parsed.
function hasShellReadOnlyMarker(command, start, program) {
  let cursor = start;
  let tokens = 0;
  while (tokens < MAX_SHELL_VETO_TOKENS) {
    cursor = skipShellBlanks(command, cursor);
    if (cursor >= command.length) break;
    const next = readShellWord(command, cursor);
    if (!next) break; // separator, quote-led oddity or an oversized word
    tokens += 1;
    const raw = next.word;
    const lower = raw.toLowerCase();
    if (SHELL_READONLY_FLAGS.has(lower)) return true;
    if (/^-[A-Za-z]+$/.test(raw)) {
      const letters = SHELL_SHORT_READONLY_LETTERS.get(program);
      if (letters) {
        for (let index = 1; index < raw.length; index += 1) {
          if (letters.includes(raw[index])) return true;
        }
      }
    }
    // `git stash list`, `git stash show`, `git stash push -m list` (the last is
    // a harmless false negative: a later bare word "list"/"show" vetoes).
    if (program === 'git' && (lower === 'list' || lower === 'show')) return true;
    cursor = next.next;
  }
  return false;
}

// Returns undefined or one of the three fixed rule names. It never returns
// any part of the command. Only the leading word (and for subcommand programs
// the first non-option following word) is inspected; the rest of the command,
// quotes and later statements are never interpreted, apart from the bounded
// read-only marker veto below. False negatives simply fall back to 0.14
// behavior; false positives can only clear shell scars.
export function shellMutationOf(exec) {
  try {
    if (!SHELL_TOOL_SET.has(exec?.name)) return undefined;
    const args = exec.arguments;
    if (!isObject(args) || typeof args.command !== 'string') return undefined;
    const command = args.command;
    const start = skipShellBlanks(command, 0);
    if (start >= command.length) return undefined;
    const first = readShellWord(command, start);
    if (!first) return undefined;
    // PowerShell command names are case-insensitive; POSIX shell command names
    // are not, so bash matches the written word as-is against lower-case words.
    const powershell = exec.name === 'pwsh';
    const word = powershell ? first.word.toLowerCase() : first.word;
    if (SHELL_FILE_COMMANDS.has(word)) {
      return hasShellReadOnlyMarker(command, first.next, word) ? undefined : SHELL_MUTATION_FILE;
    }
    const handler = SHELL_SUBCOMMAND_MUTATORS.get(word);
    if (!handler) return undefined;
    let cursor = first.next;
    let optionsSkipped = 0;
    for (;;) {
      cursor = skipShellBlanks(command, cursor);
      if (cursor >= command.length) return undefined;
      const next = readShellWord(command, cursor);
      if (!next) return undefined; // separator before any subcommand word
      if (next.word.startsWith('-')) {
        optionsSkipped += 1;
        if (optionsSkipped > MAX_SHELL_OPTION_TOKENS) return undefined;
        cursor = next.next;
        continue;
      }
      const subcommand = powershell ? next.word.toLowerCase() : next.word;
      if (!handler.words.has(subcommand)) return undefined;
      return hasShellReadOnlyMarker(command, first.next, word) ? undefined : handler.rule;
    }
  } catch {
    return undefined;
  }
}

// Classify a real pwsh/bash final result from its structured output envelope.
// DSH's tool pipeline returns foreground shell failures as isError:false with
// value.kind === 'foreground' and a non-zero/null exitCode (the rendered text
// and exit code are content for the model). Only these machine fields are
// inspected; stdout/stderr text is never read, stored or returned.
//   { kind:'success' }             exit 0, completed normally
//   { kind:'failure', code }       EXIT_<n> | TIMEOUT | SIGNAL_<name> | NO_EXIT
//   { kind:'control' }             aborted/stopped: neither failure nor success
//   { kind:'incomplete' }          background/promoted/unknown envelope or a
//                                  plain-string value (rendered-text tool variants):
//                                  no verdict, never a success
//   undefined                      no structured shell envelope: legacy behavior
export function shellOutcomeOf(result) {
  let value;
  try {
    value = result?.value;
  } catch {
    return { kind: 'unreadable' };
  }
  // The standard tools return an object envelope. A plain string is a
  // rendered-text-only variant (for example the separate persistent-shell
  // tools that register the same names); it has no structured exit status, so
  // it must neither arm nor clear a scar rather than be treated as success.
  if (typeof value === 'string') return { kind: 'incomplete' };
  if (!isObject(value)) return undefined;
  const kind = value.kind;
  if (kind === 'background' || kind === 'promoted') return { kind: 'incomplete' };
  if (typeof kind === 'string' && kind !== 'foreground') return { kind: 'incomplete' };
  let exitCode;
  let timedOut;
  let aborted;
  let stoppedRaw;
  let signal;
  let sandboxDenied;
  let sandboxRunnerFailed;
  try {
    if (kind !== 'foreground' && !('exitCode' in value)) return undefined;
    exitCode = value.exitCode;
    timedOut = value.timedOut === true;
    aborted = value.aborted === true;
    stoppedRaw = value.stopped;
    signal = typeof value.signal === 'string' && value.signal ? value.signal : null;
    const sandbox = value.sandbox;
    sandboxDenied = isObject(sandbox) && sandbox.denied === true;
    sandboxRunnerFailed = isObject(sandbox) && sandbox.runnerFailed === true;
  } catch {
    return { kind: 'unreadable' };
  }
  if (!(exitCode === null || Number.isInteger(exitCode))) return { kind: 'incomplete' };
  const wasStopped = typeof stoppedRaw === 'string' ? stoppedRaw.length > 0 : stoppedRaw === true;
  // Cancellation or an external stop is control, never evidence of failure or
  // success. This mirrors the existing control-error exclusion.
  if (aborted || wasStopped) return { kind: 'control' };
  // A sandbox policy denial or sandbox runner failure means the command did
  // not run as a normal command (DSH renders it as a policy notice, not a
  // command failure). It is control: neither a strike nor a success.
  if (sandboxDenied || sandboxRunnerFailed) return { kind: 'control' };
  if (timedOut) return { kind: 'failure', code: 'TIMEOUT' };
  // DSH renders a signal as authoritative over a numeric exit code; follow it.
  if (signal !== null) return { kind: 'failure', code: signalCode(signal) };
  if (exitCode === 0) return { kind: 'success' };
  if (Number.isInteger(exitCode)) return { kind: 'failure', code: clip(`EXIT_${exitCode}`, 40) };
  return { kind: 'failure', code: 'NO_EXIT' };
}

function signalCode(signal) {
  const clean = String(signal).toUpperCase().replace(/[^A-Z0-9_+.-]/g, '').slice(0, 24);
  return clean ? `SIGNAL_${clean}` : 'SIGNAL';
}

function errorCodeOf(result) {
  const structured = sharedErrorCodeOf(result);
  if (structured) return { code: clip(structured, 40), structured: true };
  if (typeof result?.error?.message === 'string' && result.error.message) {
    return { code: clip(result.error.message, 60), structured: false };
  }
  return { code: 'ERROR', structured: false };
}

function errorMessageOf(result) {
  const message = result?.error?.message;
  return typeof message === 'string' ? clip(message, 120) : '';
}

function sessionOf(exec) {
  const session = exec?.agent?.session;
  return session && typeof session === 'object' ? session : undefined;
}

// `forObservation` is true only on the tool-result path. Since 0.19.0 a
// subagent session is observed when includeSubagents is true (full, blocking)
// or 'perception' (read-only stall sense only: no scars, never denied).
// checkBeforeTool and the scar tool never pass forObservation, so a
// 'perception' subagent can never be blocked or own enforceable scars.
function trackedSession(state, exec, { ignoreTool = true, forObservation = false } = {}) {
  if (ignoreTool && IGNORED_TOOLS.has(exec?.name)) return undefined;
  const session = sessionOf(exec);
  if (!session) return undefined;
  if (isSubagent(session)) {
    const mode = state.config.includeSubagents;
    const allowed = mode === true || (forObservation && mode === 'perception');
    if (!allowed) return undefined;
  }
  if (!matchesPreset(session, state.config.presets, state.resolvePreset)) return undefined;
  return session;
}

function bucketFor(state, session) {
  let bucket = state.sessions.get(session);
  if (!bucket) {
    bucket = new Map();
    state.sessions.set(session, bucket);
  }
  return bucket;
}

// Behavior history is intentionally tiny and content-free: per tracked session
// an array of { at, key } failure events, where key is the same callKeyOf hash
// the scar bucket already uses. No tool name, argument, command or output is
// stored here. The WeakMap follows the session's lifetime; nothing is persisted.
function behaviorRecord(state, session, create = false) {
  if (!state.behaviors || !session || typeof session !== 'object') return undefined;
  let record = state.behaviors.get(session);
  if (!record && create) {
    // `settled` is false while the latest observed outcome was a counted
    // failure and becomes true as soon as any other tracked tool result is
    // observed. It only gates the public display summary (0.17.0); the
    // events themselves stay in the ledger until the existing clear rules.
    record = { events: [], settled: false };
    state.behaviors.set(session, record);
  }
  return record;
}

function liveBehaviorEvents(state, session, now) {
  const record = behaviorRecord(state, session);
  if (!record || !Array.isArray(record.events) || record.events.length === 0) return [];
  if (!Number.isFinite(now)) return [];
  const cutoff = now - BEHAVIOR_WINDOW_MS;
  const kept = record.events.filter((event) => event && typeof event.at === 'number' && event.at > cutoff);
  if (kept.length === 0) state.behaviors.delete(session);
  else if (kept.length !== record.events.length) record.events = kept;
  return kept;
}

function recordBehaviorFailure(state, session, key, now) {
  if (typeof key !== 'string' || !key || !Number.isFinite(now)) return;
  try {
    const record = behaviorRecord(state, session, true);
    if (!record) return;
    record.settled = false;
    const cutoff = now - BEHAVIOR_WINDOW_MS;
    record.events = record.events.filter((event) => event && typeof event.at === 'number' && event.at > cutoff);
    record.events.push({ at: now, key });
    if (record.events.length > 1) record.events.sort((left, right) => left.at - right.at);
    if (record.events.length > BEHAVIOR_MAX_EVENTS) {
      record.events.splice(0, record.events.length - BEHAVIOR_MAX_EVENTS);
    }
  } catch {
    // The behavior cue is best-effort and must never affect the scar path.
  }
}

// 0.17.0 activity gate: any tracked tool result that is not a counted failure
// (ordinary/soft success, ignored control, incomplete or unkeyable outcome)
// first hides the public stall cue. A later counted failure re-arms it from
// the same bounded history, so the cue is shown only right after a counted
// failure, never while the latest observed outcome is something else.
function settleBehavior(state, session) {
  try {
    const record = behaviorRecord(state, session);
    if (record) record.settled = true;
  } catch {
    // Best-effort only; never affects the scar path.
  }
}

function clearBehavior(state, session) {
  try {
    state.behaviors?.delete?.(session);
  } catch {
    // Best-effort only.
  }
}

function dropBehaviorKeys(state, session, keys) {
  try {
    const record = behaviorRecord(state, session);
    if (!record || !keys || keys.size === 0) return;
    record.events = record.events.filter((event) => !keys.has(event.key));
    if (record.events.length === 0) state.behaviors.delete(session);
  } catch {
    // Best-effort only.
  }
}

function resolveBehaviorSuccess(state, session, key) {
  if (typeof key !== 'string' || !key) return;
  dropBehaviorKeys(state, session, new Set([key]));
}

function pruneBucket(state, bucket, now) {
  for (const [key, scar] of bucket) {
    if (now - scar.lastAt > state.config.ttlMs) bucket.delete(key);
  }
  while (bucket.size > state.config.maxScars) {
    let oldestKey;
    let oldestAt = Infinity;
    for (const [key, scar] of bucket) {
      if (scar.lastAt < oldestAt) {
        oldestAt = scar.lastAt;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) break;
    bucket.delete(oldestKey);
  }
}

// A successful built-in write/edit/apply_patch is direct evidence that the
// workspace changed, so earlier pwsh/bash failures may describe stale
// conditions. Drop only shell scars (family or exact); non-shell scars stay.
// This is the deterministic analogue of re-checking a changed object instead of
// trusting an old verdict; it is deliberately fail-open and needs no content.
function invalidateShellScars(state, session, now) {
  const bucket = state.sessions.get(session);
  if (!bucket) return 0;
  pruneBucket(state, bucket, now);
  let cleared = 0;
  for (const [key, scar] of bucket) {
    if (SHELL_TOOL_SET.has(scar.tool)) {
      bucket.delete(key);
      cleared += 1;
    }
  }
  return cleared;
}

function isObservedMutation(exec, result) {
  try {
    // Missing/malformed outcomes are not evidence that a file changed.
    if (!MUTATING_TOOLS.has(exec?.name) || !isObject(result) || result.isError === true) return false;
    if (exec.name === 'str_replace_editor') {
      // 'view' is read-only. Only the writing commands count; an unknown or
      // missing command is not evidence of a change.
      const command = exec?.arguments?.command;
      if (typeof command !== 'string' || !STR_REPLACE_MUTATING_COMMANDS.has(command)) return false;
    }
    const value = result.value;
    if (!isObject(value)) return true;
    // A cancelled save is not evidence of a change. When an operations list is
    // present (apply_patch commit), at least one completed operation is needed.
    if (value.cancelled === true) return false;
    if (Array.isArray(value.operations)) {
      return value.operations.some((operation) => isObject(operation) && operation.status === 'completed');
    }
    return true;
  } catch {
    return false;
  }
}

// A successful mutator is still a call in its own right: clear the scar for
// exactly this mutation call (same tool + arguments) before invalidating stale
// shell scars. Other non-shell scars stay. The key is computed only when the
// bucket actually holds a scar for this tool, so a huge successful patch with
// no prior patch scar is never serialized just for this lookup.
function clearOwnMutationScar(state, session, exec, now) {
  const bucket = state.sessions.get(session);
  if (!bucket) return 0;
  pruneBucket(state, bucket, now);
  let hasToolScar = false;
  for (const scar of bucket.values()) {
    if (scar.tool === exec.name) {
      hasToolScar = true;
      break;
    }
  }
  if (!hasToolScar) return 0;
  let key;
  try {
    key = callKeyOf(exec);
  } catch {
    return 0;
  }
  if (!key) return 0;
  return bucket.delete(key) ? 1 : 0;
}

export function createImmuneState(rawConfig = {}, options = {}) {
  const config = normalizeConfig(rawConfig);
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  return {
    config,
    resolvePreset: typeof options.resolvePreset === 'function' ? options.resolvePreset : undefined,
    sessions: new WeakMap(),
    behaviors: new WeakMap(),
    now: () => clock(),
  };
}

/**
 * Observe one final tool outcome. For pwsh/bash, a foreground non-zero exit,
 * timeout, signal or missing exit status counts as failure even though DSH
 * reports isError:false; only a normal exit 0 clears. A successful built-in
 * write/edit/apply_patch invalidates shell scars. Other tools keep the
 * isError-based semantics. Control/cancellation outcomes are ignored.
 * @returns a small diagnostic object (useful in tests), never throws on missing data.
 */
export function observeToolResult(state, exec, result, now = state.now()) {
  try {
    return observeToolResultInner(state, exec, result, now);
  } catch {
    // Observation is fail-open and never throws on hostile/malformed data.
    return { kind: 'ignored-error' };
  }
}

function observeToolResultInner(state, exec, result, now) {
  const session = trackedSession(state, exec, { forObservation: true });
  if (!session) return { kind: 'ignored' };
  // A non-finite clock cannot tell whether the outcome is newer than the
  // recorded failures; leave the gate (like the ledger) untouched.
  if (Number.isFinite(now)) settleBehavior(state, session);
  if (isObservedMutation(exec, result)) {
    const own = clearOwnMutationScar(state, session, exec, now);
    const shell = invalidateShellScars(state, session, now);
    clearBehavior(state, session);
    return { kind: 'mutated', cleared: own + shell };
  }
  // A structured, normally completed foreground shell command whose leading
  // word is a recognized file/git/package mutator is shell-side evidence that
  // workspace conditions may have changed. Only a real exit-0 success reaches
  // this branch; failures, timeouts, signals, control/aborted, sandbox policy
  // outcomes, incomplete envelopes and legacy envelope-less mocks never do.
  if (SHELL_TOOL_SET.has(exec.name) && result?.isError !== true) {
    const shellOutcome = shellOutcomeOf(result);
    if (shellOutcome?.kind === 'success') {
      const rule = shellMutationOf(exec);
      if (rule !== undefined) {
        const cleared = invalidateShellScars(state, session, now);
        clearBehavior(state, session);
        return { kind: 'mutated', cleared, via: 'shell', rule };
      }
    }
  }
  const key = callKeyOf(exec);
  if (!key) return { kind: 'ignored' };
  const exactKey = exactCallKeyOf(exec);
  // Read an existing scar bucket without creating one: a read-only
  // 'perception' subagent must not allocate even an empty scar map.
  const currentBucket = state.sessions.get(session);
  if (currentBucket) pruneBucket(state, currentBucket, now);
  const previous = currentBucket?.get(key);

  let shellFailureCode;
  if (result?.isError !== true) {
    if (SHELL_TOOL_SET.has(exec.name)) {
      const outcome = shellOutcomeOf(result);
      if (outcome?.kind === 'control') return { kind: 'ignored-control', key };
      if (outcome?.kind === 'incomplete' || outcome?.kind === 'unreadable') {
        // No completed foreground verdict: neither arm nor clear an old scar.
        return { kind: 'ignored-incomplete', key };
      }
      if (outcome?.kind === 'failure') shellFailureCode = outcome.code;
    }
    if (shellFailureCode === undefined) {
      resolveBehaviorSuccess(state, session, key);
      if (previous) currentBucket.delete(key);
      return previous ? { kind: 'cleared', key } : { kind: 'ignored' };
    }
  }
  let errorCode;
  if (shellFailureCode !== undefined) {
    // Code comes only from structured shell fields (exit code/timedOut/signal),
    // never from stdout/stderr text.
    errorCode = shellFailureCode;
  } else {
    const errorInfo = errorCodeOf(result);
    // Only a structured code/name may exempt a failure. A free-form message
    // that happens to spell a control code is still displayed as an error.
    if (errorInfo.structured && IGNORED_ERROR_CODES.has(errorInfo.code)) return { kind: 'ignored-control', key };
    errorCode = errorInfo.code;
  }

  const strikes = (previous?.strikes ?? 0) + 1;
  // 0.19.0: 'perception' subagents get only the read-only cross-signature
  // stall ledger. No scar bucket entry is created, so nothing can ever be
  // blocked or shown as blocked/armed for them; behavior events are bounded,
  // per-session and content-free exactly like the root's stall ledger.
  if (isSubagent(session) && state.config.includeSubagents === 'perception') {
    recordBehaviorFailure(state, session, key, now);
    return { kind: 'recorded', key, perceptionOnly: true };
  }
  const bucket = bucketFor(state, session);
  const block = strikes >= state.config.strikeThreshold && state.config.mode === 'enforce';
  const forms = new Set(previous?.forms ?? []);
  if (exactKey && forms.size < MAX_TRACKED_FORMS) forms.add(exactKey.slice(0, 16));
  bucket.set(key, {
    key,
    id: key.slice(0, 16),
    tool: exec.name,
    family: isShellFamilyCall(exec),
    strikes,
    firstAt: previous?.firstAt ?? now,
    lastAt: now,
    errorCode,
    errorMessage: shellFailureCode !== undefined ? '' : errorMessageOf(result),
    blockedUntil: block ? now + state.config.cooldownMs : 0,
    forms,
  });
  recordBehaviorFailure(state, session, key, now);
  pruneBucket(state, bucket, now);
  return { kind: block ? 'armed' : 'recorded', key, strikes };
}

/**
 * Decide before an identical call runs. Returns undefined to delegate to the
 * next waterfall listener, or a DSH `deny` decision carrying a stable code.
 */
export function checkBeforeTool(state, exec, now = state.now()) {
  if (state.config.mode !== 'enforce') return undefined;
  const session = trackedSession(state, exec);
  if (!session) return undefined;
  const key = callKeyOf(exec);
  if (!key) return undefined;
  const bucket = state.sessions.get(session);
  if (!bucket) return undefined;
  pruneBucket(state, bucket, now);
  const scar = bucket.get(key);
  if (!scar || !scar.blockedUntil || now >= scar.blockedUntil) return undefined;
  const seconds = Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000));
  const forms = scar.forms?.size ?? 1;
  const formNote = forms > 1 ? `（${forms} 种写法）` : '';
  const label = scar.family
    ? `同一 ${scar.tool} 命令（只改空白或 description 不算新做法）`
    : `相同参数的 ${scar.tool} 调用`;
  return {
    kind: 'deny',
    reason: `ZHAO_SCAR: ${label}已失败 ${scar.strikes} 次${formNote}（${scar.errorCode}）；该调用暂停 ${seconds}s。不要原样重试${scar.family ? '或只改写法' : ''}；改变做法或修正条件。如条件已变化，可调用 zhao_scar{op:"forgive",args:{id:"${scar.id}"}} 后重试。`,
    info: { name: 'ZhaoScarBlocked', code: SCAR_ERROR_CODE },
  };
}

export function inspectScars(state, session, now = state.now()) {
  if (!session) return [];
  const bucket = state.sessions.get(session);
  if (!bucket) return [];
  pruneBucket(state, bucket, now);
  return [...bucket.values()]
    .sort((left, right) => right.lastAt - left.lastAt)
    .map((scar) => ({
      id: scar.id,
      tool: scar.tool,
      errorCode: scar.errorCode,
      errorMessage: scar.errorMessage,
      strikes: scar.strikes,
      forms: scar.forms ? Math.max(1, scar.forms.size) : 1,
      blocked: Boolean(scar.blockedUntil && now < scar.blockedUntil),
      blockedForSec: scar.blockedUntil && now < scar.blockedUntil
        ? Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000))
        : 0,
      ageSec: Math.max(0, Math.ceil((now - scar.lastAt) / 1000)),
    }));
}

// Raw cross-signature stall arithmetic, independent of whether the cue is
// currently shown. Used by the exported summary below and by forgive's
// residual disclosure (which must not depend on the display switch).
function computeBehaviorStall(state, session, now) {
  if (!state || !session || !state.behaviors || !Number.isFinite(now)) return undefined;
  const events = liveBehaviorEvents(state, session, now);
  if (events.length < BEHAVIOR_MIN_FAILURES) return undefined;
  const distinct = new Set(events.map((event) => event.key)).size;
  if (distinct < BEHAVIOR_MIN_DISTINCT) return undefined;
  let earliest = events[0].at;
  for (let index = 1; index < events.length; index += 1) {
    if (events[index].at < earliest) earliest = events[index].at;
  }
  return {
    state: 'stall',
    failures: events.length,
    distinct,
    spanMs: Math.max(0, now - earliest),
  };
}

// Cross-signature stall summary: derived only from the in-memory behavior
// events. Returns undefined until at least BEHAVIOR_MIN_FAILURES counted
// failures from at least BEHAVIOR_MIN_DISTINCT signatures are live in the
// window. The result has three integers and a fixed state word; it carries no
// tool names, keys, arguments, error codes or paths.
// 0.16.1: behaviorCue:false hides only this public summary (events are still
// recorded, bounded and cleared as usual); it never touches scar accounting,
// invalidation or blocking. Intended for controlled A/B runs.
export function behaviorStallSummary(state, session, now = state.now()) {
  if (!state || !session || !state.behaviors || !Number.isFinite(now)) return undefined;
  if (state.config?.behaviorCue === false) return undefined;
  const summary = computeBehaviorStall(state, session, now);
  if (summary === undefined) return undefined;
  // A hostile/hand-crafted record with a throwing getter hides the cue rather
  // than throwing out of this public summary (ENV's safeSignalText also guards).
  try {
    const record = behaviorRecord(state, session);
    if (record?.settled === true) return undefined;
  } catch {
    return undefined;
  }
  return summary;
}

// Minimal read-only summary for the ENV card. Only scars that reached the
// strike threshold (or are currently blocked) are surfaced; a single ordinary
// tool error is already visible as fb=cur:toolErr. No ids, argument hashes,
// error codes/messages or paths leave this function — only counts, tool names,
// blocked state and remaining seconds. Since 0.16.0 an optional `loop` object
// (three integers + state word) may accompany the summary, or be the only
// content when no scar is armed.
export function scarSenseSummary(state, session, now = state.now()) {
  if (!state || !session) return undefined;
  const bucket = state.sessions.get(session);
  const armed = [];
  if (bucket) {
    pruneBucket(state, bucket, now);
    const threshold = state.config.strikeThreshold || 1;
    for (const scar of bucket.values()) {
      const blocked = Boolean(scar.blockedUntil && now < scar.blockedUntil);
      if (!blocked && scar.strikes < threshold) continue;
      armed.push({
        tool: typeof scar.tool === 'string' && scar.tool ? scar.tool : '?',
        blocked,
        blockedForSec: blocked ? Math.max(1, Math.ceil((scar.blockedUntil - now) / 1000)) : 0,
        strikes: scar.strikes,
        lastAt: scar.lastAt,
      });
    }
  }
  const loop = behaviorStallSummary(state, session, now);
  if (armed.length === 0 && !loop) return undefined;
  armed.sort((left, right) => Number(right.blocked) - Number(left.blocked) || right.lastAt - left.lastAt);
  const summary = {
    count: armed.length,
    blocked: armed.filter((entry) => entry.blocked).length,
    entries: armed.slice(0, 4),
  };
  if (loop) summary.loop = loop;
  return summary;
}

export function forgiveScars(state, session, selector = {}, now = state.now()) {
  if (!session) return 0;
  const bucket = state.sessions.get(session);
  if (selector.all === true) {
    clearBehavior(state, session);
    if (!bucket) return 0;
    pruneBucket(state, bucket, now);
    const count = bucket.size;
    bucket.clear();
    return count;
  }
  if (!bucket) return 0;
  pruneBucket(state, bucket, now);
  if (typeof selector.id === 'string' && selector.id) {
    for (const [key, scar] of bucket) {
      if (scar.id === selector.id) {
        bucket.delete(key);
        dropBehaviorKeys(state, session, new Set([key]));
        return 1;
      }
    }
    return 0;
  }
  if (typeof selector.tool === 'string' && selector.tool) {
    let count = 0;
    const removed = new Set();
    for (const [key, scar] of bucket) {
      if (scar.tool === selector.tool) {
        bucket.delete(key);
        removed.add(key);
        count += 1;
      }
    }
    dropBehaviorKeys(state, session, removed);
    return count;
  }
  return 0;
}

const SCAR_DESCRIPTION = [
  '照 · 免疫疤痕：查看或豁免当前会话里重复失败形成的短期疤痕。普通工具按“同一工具 + 完全相同的参数”；pwsh/bash 单行命令仅在可判定的语法子集内把引号外空白差异和仅用于说明的 description 视为同一命令，其余回退精确签名。',
  '另在 [ENV] 提供只读的行为停滞便签（不拦截）：同一会话短时间窗内多个不同签名连续失败、且没有成功的内置写或词表内 shell 写时，可能显示 loop=stall(fails,distinct,span)；同签名成功只去掉该签名事件，之后提示仍可能再次成立。它只提醒，不改变疤痕、放行或拦截；zhao-immune 配置 behaviorCue=false 可只隐藏该便签（默认 true，供 A/B 对照）。0.17.0 起有只读活动性闸门：便签只在最近一次被免疫观察到的工具结果仍是计入失败时显示；任何其它被观察结果（普通成功、软失败、控制/未完成等）先让它退场，但失败账本保留；下一次计入失败会重置闸门，若届时窗口内事件仍达 4 次/3 种签名则立即重新显示，否则照常等条件满足。详见 map。',
  'op ∈ map/status/forgive。status 列出活跃疤痕（含 id、工具、错误码、连续失败次数、不同写法数 forms、剩余封禁秒数）；forgive 需在 args 中且只指定 all、id、tool 之一。',
  '失败信号：DSH 标记 isError 的工具错误（结构化控制码除外，含 SANDBOX_UNAVAILABLE 及沙箱准备/升级控制码），或 pwsh/bash 前台结果（value.kind=foreground）中退出码非 0、超时、被信号终止或无退出码；signal 非空时信号优先于退出码；err 仅由结构化字段给出，如 EXIT_1、TIMEOUT、SIGNAL_SIGKILL、NO_EXIT，不保存 stdout/stderr。正常成功清除对应签名。被中止/停止、沙箱策略拒绝或沙箱运行器失败、后台或提升为后台、以及只有纯文本 value 的持久终端变体，不计失败也不清除；其余软失败仍不计失败并按成功清签名。观察到成功的内置工作区修改（write/edit/apply_patch，或 str_replace_editor 的 create/str_replace/insert；view 只读不算）会清除它自己的本次签名，并使当前会话所有 pwsh/bash 疤痕失效（视为条件已变，非 shell 疤痕保留）。同样，当前台结构化成功（exit 0、无信号/超时/中止/沙箱拒绝）且命令以固定词表中的常见写文件、工作区 git 或安装/清理类子命令开头（如 Set-Content、rm、cp、git checkout/apply/restore、npm install、cargo install；只看开头命令词与子命令型程序的第一个非选项词）时，也视为可能的 shell 侧修改并使全部 shell 疤痕失效；重定向、sed -i、解释器脚本、构建（npm run build/make）以及格式化器（cargo fmt、dotnet format、gofmt -w、black、prettier --write、eslint --fix 等）不在词表内，不触发；--dry-run/--check/--list/--stat/--version、git/rsync 的 -n、tar 的 -t*、unzip 的 -l/-t、zip 的 -s*、apt 的 -s、git stash list/show 等只读标记会否决命中、退回 0.14；词法识别仍是欠覆盖与粗粒度的：带取值选项可能被误读（如 git -C checkout status 会多清），只读标记也可能被漏判（如 tee 无文件参数、Tee-Object -Var 缩写、robocopy/xcopy /L、超过 24 词、超长词截断、位于分隔符后或词表外写法），误识别只可能多清 shell 疤痕，不会多拦。',
  '疤痕只在当前进程的会话内存中，不写磁盘、不跨会话/重启。拦截是宿主侧反射，不是模型自省；只影响预设过滤命中的会话。',
].join('\n');

const SCAR_PARAMETERS = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: [...SCAR_OPS],
      description: 'map 查看说明；status 查看当前会话疤痕；forgive 豁免。',
    },
    args: {
      type: 'object',
      additionalProperties: true,
      properties: {
        all: { type: 'boolean', description: '豁免当前会话全部疤痕。' },
        id: { type: 'string', description: '要豁免的疤痕 id（来自 status）。' },
        tool: { type: 'string', description: '豁免某个工具的全部疤痕。' },
        reason: { type: 'string', description: '可选：本次豁免的原因（仅回显，不持久化）。' },
      },
    },
  },
  required: ['op'],
  additionalProperties: false,
};

const SCAR_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    tracked: { type: 'boolean' },
    count: { type: 'integer' },
    forgiven: { type: 'integer' },
    scars: { type: 'array', items: { type: 'object', additionalProperties: true } },
    mode: { type: 'string' },
    threshold: { type: 'integer' },
    cooldownMs: { type: 'integer' },
    ttlMs: { type: 'integer' },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

function mapText(config) {
  return [
    'zhao_scar：会话内存中的重复失败疤痕。',
    `行为停滞便签（0.16.0，只读、不拦截）：同一会话 ${Math.round(BEHAVIOR_WINDOW_MS / 60000)} 分钟内累计计入至少 ${BEHAVIOR_MIN_FAILURES} 次失败、且来自至少 ${BEHAVIOR_MIN_DISTINCT} 个不同签名时，[ENV] 可能多一行 loop=stall(fails=N,distinct=M,span=Km)（受 feedback 开关与预算约束）。0.19.0 起，根预设的 zhao-immune 默认 includeSubagents='perception'：子代理会话只被只读观察，它自己的 [ENV-SUB] 也可能出现同一格式的 loop=；不创建疤痕、不封锁任何子代理调用、也没有子代理的 scar=，不能 forgive；子代理的停滞历史随该会话的成功内置写/词表内 shell 写清空，或等窗口到期。includeSubagents=true 才把子代理纳入完整免疫（可武装并可拦截）；false 则完全不观察子代理。它只数免疫已计入的失败次数与签名键，不读输出内容，不列工具、参数、错误或路径，span 只是最早一条失败到现在的约数分钟。成功的内置写或词表内 shell 写会清空该历史；同签名恢复成功只去掉该签名的事件（之后提示仍可能再次成立）；forgive all 清空全部行为事件，forgive id/tool 清除当前疤痕桶内对应键的事件（默认 ttlMs=60 分钟 ≥ 窗口 10 分钟、maxScars=64 ≥ 上限 16 时，现行事件都有对应疤痕；若自定义更短的 TTL/更小的上限让疤痕先消失，残留事件需用 forgive all 或等窗口到期）；时间窗到期自动消失；历史上限 ${BEHAVIOR_MAX_EVENTS} 条。它不创建、延长或清除任何疤痕，不改变放行或拦截。配置 behaviorCue=false（默认 true，0.16.1）时只隐藏本便签：behaviorStallSummary 返回 undefined、[ENV] 不出现 loop=，但失败记账、疤痕、失效与拦截完全不变；供对照实验用。0.17.0 活动性闸门（只读显示规则）：便签只在“最近一次被免疫观察到的工具结果仍是计入失败”时显示；任何其它被跟踪的结果（普通/软成功、控制、未完成、无键结果，以及同签名成功）先令该行为记录的 settled=true 使展示摘要静默（仅当 now 有限；非有限时钟不改变闸门），但失败事件原样保留、同签名成功仍只删该键事件；下一次计入失败把 settled 清零，若届时窗口内事件仍达阈值则立即重新显示（旧事件仍计入 fails/distinct/span；若旧事件已过期或被同签名成功删到阈值以下，则不会亮，照常等条件再次满足）。内置写或词表内 shell 写成功仍清空全部事件；被免疫忽略的工具（zhao_scar 自身等）不改变闸门；forgive 残留提示按原始账本计算，不受闸门影响。子代理观察由 includeSubagents 决定：独立免疫模块默认 false（不跟踪也不显示）；0.19.0 根预设默认 'perception'（只读行为账本，不建可执行疤痕、不拦截；停滞便签只出现在该子代理自己的 [ENV-SUB]）；true 才完整跟踪并可按疤痕拦截。`,
    'op=map|status|forgive',
    'status：列出当前会话的活跃疤痕及剩余封禁时间。',
    'forgive：args 中只给 all、id、tool 之一；条件变化后可豁免，reason 仅回显。',
  '签名：普通工具按工具名 + 完整参数；pwsh/bash 的单行命令在可判定语法子集内另按保守壳命令归一——忽略引号外连续空格/制表符、首尾空白以及仅作界面说明的 description。ASCII 引号内或转义空白、多行命令/heredoc/--%、workdir/timeoutMs/run_in_background/权限参数等改动仍是不同签名。回退精确签名的情形包括：PowerShell 弯引号、不在未转义外层空白/;/| 或起点之后的 <#（如紧贴 bareword/命令名，或经反引号转义的空白/;/| 之后）、${…}、bash extglob、双引号内的 bash 反引号/$()/… 或 PowerShell $() 等嵌套替换。',
    `status 的 forms 是同一签名下观察到的不同原始写法数（最多计 ${MAX_TRACKED_FORMS} 种，达到上限后不再增加）。`,
    '失败判定：DSH isError 的工具错误（SANDBOX_UNAVAILABLE 等结构化控制码除外），或 pwsh/bash 前台结构化结果（value.kind=foreground）中 exitCode 非 0、timedOut、signal 非空或无退出码；signal 非空时 SIGNAL_<名> 优先于数字退出码（与 DSH 渲染一致）。err 显示 EXIT_n、TIMEOUT、SIGNAL_<名> 或 NO_EXIT，只取自结构化字段，不读取也不保存 stdout/stderr 文本，errorMessage 留空。',
    '控制与未完成：aborted/stopped、sandbox.denied 或 sandbox.runnerFailed 视作控制结果（命令未正常执行，不武装也不清除）；background/promoted、其他未知/畸形外壳、纯字符串 value（持久终端变体只给渲染文本）视作未完成，同样不武装也不清除；无 value 或无 exitCode 的旧式对象回退 isError 语义。',
    '清除与失效：只有正常成功（前台 exit 0 且无信号、未超时/中止/停止，或旧式无结构外壳的成功）才清除对应签名。成功的内置工作区修改（write/edit/apply_patch，或 str_replace_editor 的 create/str_replace/insert；view 只读、document_* 只写 Office 私有输出库，均不算）先清除本次调用自己的同参签名，再让当前会话所有 pwsh/bash 疤痕失效（视为条件已变；非 shell 其他疤痕保留，超大补丁也能触发，取消或没有任何 completed 操作的提交不算修改）；其他软失败仍按成功清签名。',
    'shell 侧失效：pwsh/bash 的前台结构化成功（exit 0 等）且开头命令词命中固定词表时，也视为可能的 shell 侧修改，使当前会话全部 pwsh/bash 疤痕失效（非 shell 保留）。词表三类：文件命令（PowerShell 写 cmdlet 如 Set-Content/Out-File/New-Item/Remove-Item/Export-Csv 及常用别名 rm/mv/cp/del/ni/tee，POSIX 命令 rm/mv/cp/mkdir/touch/tee/chmod/patch/tar/unzip 等）；git 的工作区子命令（checkout/switch/restore/apply/am/reset/merge/rebase/cherry-pick/revert/pull/stash/clean/rm/mv/init/clone）；安装/卸载/更新/清理类子命令（npm：install/i/ci/uninstall/remove/rm/un/update/upgrade/rebuild/dedupe/prune/link/unlink/init/add；pnpm/yarn 类似；pip/pip3/pipx：install/uninstall/upgrade/upgrade-all；poetry：add/remove/install/update/lock/init/new；cargo：add/remove/install/uninstall/update/init/new/clean/vendor；dotnet：add/remove/new/restore/clean；apt/apt-get/dnf/yum/apk/brew：install/remove/uninstall/upgrade/update/autoremove/dist-upgrade/full-upgrade/add/purge/del/erase）。格式化器（cargo fmt/fix、dotnet format、gofmt -w、black、prettier --write、eslint --fix）不在词表内。只读子命令（git status/diff/log/add/commit/fetch、npm test/run/exec、npx、cargo build/test、dotnet build/test 等）不算。pwsh 下命令名大小写不敏感，bash 下按原样。只读开头命令词（及子命令型程序的第一个非选项词；最多跳过 16 个选项词），不解析后续语句、引号、重定向或参数；但会在首个简单命令内再看至多 24 个词，遇分隔符即停，若见到只读意图标记则否决命中、退回 0.14：--dry-run/--check/--verify-no-changes/--list/--list-only/--stat/--numstat/--shortstat/--summary/--simulate/--just-print/--recon/--no-act/--version/--help/-Variable/-WhatIf，git 与 rsync 的含 n 短开关（如 -n/-nd/-avn）、tar 的含 t 短开关（如 -tf/-tzf）、unzip 的含 l/t 短开关（-l/-t）、zip 的含 s 短开关（-sf）、apt/apt-get 的含 s 短开关（-s），以及 git 后续词 list/show（如 git stash list/show）。边界：标记扫描是词法的、最多 24 词，遇分隔符或超长词（>64）即停；带取值选项仍可能被误读为子命令（如 git -C checkout status、npm --prefix install test 会多清），超过上限、位于分隔符后、词表外（如 tee 无文件参数、Tee-Object -Var 缩写、unzip -v、zip -T、robocopy/xcopy /L）的只读/间接写法不保证否决；误识别只可能多清 shell 疤痕，不会多拦、不会清非 shell、不会把失败/控制/未完成/旧式对象当成功。',
    `当前配置：enabled=${config.enabled} mode=${config.mode} threshold=${config.strikeThreshold} cooldownMs=${config.cooldownMs} ttlMs=${config.ttlMs} maxScars=${config.maxScars} behaviorCue=${config.behaviorCue} presets=${config.presets.length ? config.presets.join(',') : '*'} includeSubagents=${config.includeSubagents}`,
    '边界：只观察 DSH isError 或 pwsh/bash 结构化前台退出状态、成功的内置文件修改工具调用这一事实，以及成功壳命令的开头命令词是否在固定词表内；不读 stdout/stderr 内容，不解析渲染文本或命令全文；不覆盖持久终端工具（pwsh/bash persistent 同名但 value 为纯文本）、terminal_send、重定向/heredoc/sed -i/解释器脚本/构建/格式化器等词表外的间接改文件或外部改动；不读隐藏推理，不写文件，不跨进程；不是对错误原因或工作区实际变化的验证。',
  ].join('\n');
}

function statusText(state, tracked, scars) {
  if (!tracked) return '当前会话不在 zhao-immune 跟踪范围（preset 或 subagent 过滤）。';
  if (scars.length === 0) return `当前会话没有活跃疤痕（mode=${state.config.mode}, threshold=${state.config.strikeThreshold}）。`;
  const lines = [`当前会话有 ${scars.length} 个活跃疤痕（mode=${state.config.mode}, threshold=${state.config.strikeThreshold}）。`];
  for (const scar of scars) {
    const blocked = scar.blocked ? ` blockedFor=${scar.blockedForSec}s` : '';
    const forms = scar.forms > 1 ? ` forms=${scar.forms}` : '';
    lines.push(`- id=${scar.id} tool=${scar.tool} err=${scar.errorCode} strikes=${scar.strikes}${forms}${blocked} age=${scar.ageSec}s`);
  }
  return lines.join('\n');
}

function selectorError() {
  return {
    ok: false,
    error: 'ZHAO_SCAR_INVALID_SELECTOR',
    text: 'zhao_scar(forgive) 未执行：args 中必须且只能指定 all、id、tool 之一。',
  };
}

export function executeScarTool(state, rawArgs = {}, exec) {
  const op = rawArgs?.op;
  if (!SCAR_OPS.includes(op)) {
    return {
      ok: false,
      op: String(op ?? ''),
      error: 'ZHAO_SCAR_INVALID_OP',
      text: `zhao_scar 未执行：未知 op（可用 ${SCAR_OPS.join(', ')}）。`,
    };
  }
  if (op === 'map') {
    return {
      ok: true,
      op,
      mode: state.config.mode,
      threshold: state.config.strikeThreshold,
      cooldownMs: state.config.cooldownMs,
      ttlMs: state.config.ttlMs,
      text: mapText(state.config),
    };
  }

  const session = sessionOf(exec);
  if (!session) {
    return {
      ok: false,
      op,
      error: 'ZHAO_SCAR_NO_SESSION',
      text: `zhao_scar(${op}) 无法执行：当前调用没有绑定会话。`,
    };
  }
  const tracked = Boolean(trackedSession(state, exec, { ignoreTool: false }));
  const args = isObject(rawArgs.args) ? rawArgs.args : {};

  if (op === 'status') {
    const scars = tracked ? inspectScars(state, session) : [];
    return {
      ok: true,
      op,
      tracked,
      count: scars.length,
      scars,
      mode: state.config.mode,
      threshold: state.config.strikeThreshold,
      cooldownMs: state.config.cooldownMs,
      ttlMs: state.config.ttlMs,
      text: statusText(state, tracked, scars),
    };
  }

  if (!tracked) {
    return {
      ok: false,
      op,
      tracked: false,
      error: 'ZHAO_SCAR_NOT_TRACKED',
      text: 'zhao_scar(forgive) 未执行：当前会话不在 zhao-immune 跟踪范围。',
    };
  }
  const selectors = [args.all === true, typeof args.id === 'string' && args.id.length > 0,
    typeof args.tool === 'string' && args.tool.length > 0].filter(Boolean).length;
  if (selectors !== 1) return { ...selectorError(), op, tracked: true };
  const forgiven = forgiveScars(state, session, args);
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? `；原因：${clip(args.reason, 120)}`
    : '';
  // Residual disclosure reflects live event history, not whether the cue is
  // currently shown, so behaviorCue:false does not change forgive's text.
  const residual = computeBehaviorStall(state, session, state.now())
    ? '（行为停滞便签的历史仍有残留；可等窗口到期或 forgive all 清空。）'
    : '';
  return {
    ok: true,
    op,
    tracked: true,
    forgiven,
    text: forgiven > 0
      ? `已豁免 ${forgiven} 个疤痕${reason}。${residual}`
      : `没有匹配的活跃疤痕。${residual}`,
  };
}

const render = (_args, value) => [{
  type: 'text',
  text: typeof value?.text === 'string' ? value.text : JSON.stringify(value),
}];

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return () => {};
  if (!ctx || typeof ctx.on !== 'function' || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new Error('ZHAO_IMMUNE_UNAVAILABLE: zhao-immune requires ctx.on and ctx.tools.register');
  }
  const state = createImmuneState(config, { resolvePreset: presetResolver(ctx) });
  const disposers = [];
  const published = new Map();
  const publish = (session) => {
    if (!session || typeof session !== 'object' || published.has(session)) return;
    const disposeBridge = registerScarSense(session, () => {
      const summary = scarSenseSummary(state, session);
      // 0.16.1: with the cue switched off, an armed-scar-free session still
      // answers with a neutral empty summary so this newer provider masks any
      // older behaviorCue:true provider during reload overlap (readScarSense
      // skips providers that return undefined). scarSenseSummary's own public
      // contract is unchanged; ENV renders count:0 as no scar= and no loop=.
      if (summary === undefined && config.behaviorCue === false) {
        return { count: 0, blocked: 0, entries: [] };
      }
      return summary;
    });
    if (typeof disposeBridge === 'function') published.set(session, disposeBridge);
  };

  const offResult = ctx.on('tools/result', (exec, result) => {
    try {
      const outcome = observeToolResult(state, exec, result);
      if (outcome?.kind === 'recorded' || outcome?.kind === 'armed' || outcome?.kind === 'cleared') {
        publish(sessionOf(exec));
      }
    } catch {
      // Observation must never break the tool-result feed.
    }
  });
  if (typeof offResult === 'function') disposers.push(offResult);
  const offDisposed = typeof ctx.on === 'function'
    ? ctx.on('session/disposed', (session) => {
      try {
        const disposeBridge = published.get(session);
        if (disposeBridge) {
          published.delete(session);
          disposeBridge();
        }
      } catch {
        // Best-effort cleanup of the read-only bridge.
      }
    })
    : undefined;
  if (typeof offDisposed === 'function') disposers.push(offDisposed);

  if (config.mode === 'enforce') {
    const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const decision = checkBeforeTool(state, exec);
        if (decision) return decision;
      } catch {
        // Fail open: an immune-layer error must not disable ordinary tools.
      }
      return next();
    });
    if (typeof offPre === 'function') disposers.push(offPre);
  }

  let disposeTool;
  try {
    disposeTool = ctx.tools.register({
      name: SCAR_TOOL,
      description: SCAR_DESCRIPTION,
      parameters: SCAR_PARAMETERS,
      isConcurrencySafe: (args) => args?.op !== 'forgive',
      execute: (args, exec) => executeScarTool(state, args, exec),
      host: 'independent',
      output: {
        schema: SCAR_OUTPUT,
        render,
      },
    });
  } catch (error) {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* keep cleaning up */ }
    }
    throw error;
  }
  if (typeof disposeTool === 'function') disposers.push(disposeTool);

  return () => {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch { /* keep cleaning up */ }
    }
    for (const disposeBridge of published.values()) {
      try { disposeBridge(); } catch { /* keep cleaning up */ }
    }
    published.clear();
  };
}
