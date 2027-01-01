// Deterministic, local-only lint for files the model just wrote. It never
// executes the file. JavaScript syntax is checked in a separate `node --check`
// process (parse only); JSON/JSONL and Markdown checks stay in-process.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const MAX_LINKS_PER_FILE = 32;
export const MAX_ISSUES_PER_FILE = 8;

const CODE_FILE = /\.(?:js|mjs|cjs|jsx|ts|tsx|py|go|rs|java|c|h|cc|cpp|hpp|cs|rb|php|swift|kt|kts|sh|ps1|sql)$/i;

function clip(value, max) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function lineAt(text, index) {
  if (!Number.isFinite(index) || index < 0) return undefined;
  return text.slice(0, index).split(/\r?\n/).length;
}

export function classifyLintKind(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (/\.(?:md|markdown)$/.test(lower)) return 'markdown';
  if (/\.json$/.test(lower)) return 'json';
  if (/\.(?:jsonl|ndjson)$/.test(lower)) return 'jsonl';
  if (/\.(?:js|mjs|cjs)$/.test(lower)) return 'js';
  return 'other';
}

export function isCodeFile(filePath) {
  return CODE_FILE.test(String(filePath || ''));
}

export function isLintSupported(filePath) {
  return classifyLintKind(filePath) !== 'other';
}

function jsonIssues(text) {
  try {
    JSON.parse(text);
    return [];
  } catch (error) {
    const message = String(error?.message || '');
    const position = /position\s+(\d+)/i.exec(message);
    const line = position ? lineAt(text, Number(position[1])) : undefined;
    return [{ rule: 'json-parse', ...(line ? { line } : {}) }];
  }
}

function jsonlIssues(text) {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === '') continue;
    try {
      JSON.parse(lines[index]);
    } catch {
      return [{ rule: 'jsonl-parse', line: index + 1 }];
    }
  }
  return [];
}

function markdownIssues(text, absPath) {
  const issues = [];
  const lines = text.split(/\r?\n/);
  let fence;
  let links = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.len
        && line.slice(marker[0].length).trim() === '') {
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], len: marker[1].length, line: index + 1 };
      continue;
    }
    if (!absPath || links >= MAX_LINKS_PER_FILE) continue;
    // Ignore links shown as inline code examples.
    const stripped = line.replace(/`[^`]*`/g, ' ');
    for (const match of stripped.matchAll(/!?\[[^\]]*\]\(([^)\n]+)\)/g)) {
      if (links >= MAX_LINKS_PER_FILE) break;
      let target = match[1].trim();
      if (target.startsWith('<')) {
        const end = target.indexOf('>');
        if (end <= 1) continue;
        target = target.slice(1, end);
      } else {
        target = target.split(/\s+/)[0];
      }
      target = target.trim();
      if (!target || target.startsWith('#') || target.startsWith('//')) continue;
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) continue;
      if (target.startsWith('/') || target.startsWith('\\')) continue;
      const cut = target.search(/[?#]/);
      if (cut >= 0) target = target.slice(0, cut);
      let decoded = target;
      try { decoded = decodeURIComponent(target); } catch { /* keep raw target */ }
      if (!decoded) continue;
      links += 1;
      const resolved = resolve(dirname(absPath), decoded);
      if (!existsSync(resolved)) {
        issues.push({ rule: 'broken-link', line: index + 1, message: clip(target, 40) });
      }
    }
  }
  if (fence) issues.push({ rule: 'unclosed-fence', line: fence.line });
  return issues;
}

function parseJsError(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  let line;
  for (const candidate of lines) {
    const match = /:(\d+)\s*$/.exec(candidate.trim());
    if (match) {
      line = Number(match[1]);
      break;
    }
  }
  const errorLine = lines.find((candidate) => /^[A-Za-z]*Error:/.test(candidate.trim()));
  const message = clip((errorLine || 'syntax error').replace(/^[A-Za-z]*Error:\s*/, ''), 64);
  return { ...(Number.isInteger(line) ? { line } : {}), message };
}

const MAX_MODULE_FALLBACK_BYTES = 1_048_576;

function nodeCheckEnv() {
  const env = { ...process.env };
  if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

function runNodeCheck(args, options, input) {
  try {
    return spawnSync(process.execPath, args, {
      encoding: 'utf8',
      env: nodeCheckEnv(),
      timeout: options.timeoutMs ?? 800,
      windowsHide: true,
      shell: false,
      ...(input === undefined ? {} : { input }),
    });
  } catch (error) {
    return { error, status: null };
  }
}

// Parse-only syntax check in a separate process. It never runs the file.
// A `.js` file without `"type": "module"` is ambiguous: Node's file check parses
// it as CommonJS and rejects valid ESM syntax (`export`/`import`). When the file
// can be read within bounds, a failed CommonJS parse is retried as an ES module
// via stdin using the same on-disk bytes; passing either goal is not reported
// as a syntax issue. This is a pure syntax-goal question, so an explicit
// `"type": "commonjs"` manifest is not enforced here (runtime/module-mode
// compatibility is out of scope). `.mjs` is always module, `.cjs` always
// CommonJS. The optional `content` argument is accepted for backward
// compatibility but never used to override the file's bytes, so the two goals
// can never disagree about source.
export function checkJsSyntax(absPath, content, options = {}) {
  if (!absPath) return { ok: true, skipped: true };
  if (content && typeof content === 'object' && !(typeof content === 'string')) {
    options = content;
    content = undefined;
  }
  const result = runNodeCheck(['--check', absPath], options);
  if (result.error || result.status === null) return { ok: true, skipped: true };
  if (result.status === 0) return { ok: true };
  const cjsError = parseJsError(result.stderr || result.stdout);
  if (!/\.js$/i.test(String(absPath))) return { ok: false, ...cjsError };

  let source;
  try {
    const stat = statSync(absPath);
    if (stat.isFile() && stat.size <= MAX_MODULE_FALLBACK_BYTES) source = readFileSync(absPath, 'utf8');
  } catch { /* fall through to the CommonJS result */ }
  if (typeof source !== 'string' || source.length > MAX_MODULE_FALLBACK_BYTES) return { ok: false, ...cjsError };
  const asModule = runNodeCheck(['--input-type=module', '--check'], options, source);
  if (asModule.error || asModule.status === null) return { ok: true, skipped: true };
  if (asModule.status === 0) return { ok: true, module: true };
  // Both goals failed. The module-goal message is the useful one for an
  // ESM-intended `.js`; for genuine CommonJS syntax errors it points at the
  // same offending token/line.
  return { ok: false, ...parseJsError(asModule.stderr || asModule.stdout) };
}

/**
 * Lint one file's text. Returns { kind, supported, bytes, issues }.
 * `options.absPath` is used only for local Markdown link existence checks and
 * the external parse-only JS check; `options.syntaxCheck` is injectable for tests.
 */
export function lintContent(filePath, text, options = {}) {
  const content = String(text ?? '');
  const kind = classifyLintKind(filePath);
  if (kind === 'other') return { kind, supported: false, bytes: Buffer.byteLength(content, 'utf8'), issues: [] };
  const issues = [];
  let skipped = false;
  if (content.includes('\u0000')) {
    issues.push({ rule: 'nul-byte' });
  } else {
    const conflict = /^(<{7}(?: .*)?|>{7}(?: .*)?)\s*$/m.exec(content);
    if (conflict) issues.push({ rule: 'conflict-marker', line: lineAt(content, conflict.index) });
    if (kind === 'json') issues.push(...jsonIssues(content));
    else if (kind === 'jsonl') issues.push(...jsonlIssues(content));
    else if (kind === 'markdown') issues.push(...markdownIssues(content, options.absPath));
    else if (kind === 'js') {
      if (options.jsCheck === false) {
        skipped = true;
      } else {
        const checker = typeof options.syntaxCheck === 'function' ? options.syntaxCheck : checkJsSyntax;
        let checked;
        try {
          checked = checker(options.absPath, content, options);
        } catch {
          checked = { ok: true, skipped: true };
        }
        if (checked && checked.ok === false) {
          issues.push({
            rule: 'js-syntax',
            ...(Number.isInteger(checked.line) ? { line: checked.line } : {}),
            ...(checked.message ? { message: clip(checked.message, 64) } : {}),
          });
        } else if (checked?.skipped === true) {
          skipped = true;
        }
      }
    }
  }
  return {
    kind,
    supported: true,
    skipped,
    bytes: Buffer.byteLength(content, 'utf8'),
    issues: issues.slice(0, MAX_ISSUES_PER_FILE),
  };
}
