import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  apply,
  buildFinishCheckMessage,
  buildWorkContext,
  createWorkState,
  extractFileOps,
  extractPatchOps,
  extractVerifyCommand,
  inject,
  name,
  normalizeConfig,
  observeSessionEvent,
  observeToolResult,
} from '../lib/work-state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-work-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeSession(header = {}) {
  return {
    id: 'session-1',
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header },
  };
}

function makeExec(session, tool, args, extra = {}) {
  return { name: tool, arguments: args, agent: { id: session.id, session }, ...extra };
}

function success(value = { ok: true }) {
  return { isError: false, content: [], value };
}

function shellResult(exitCode, extra = {}) {
  return success({ kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: '/tmp', ...extra });
}

function output(text) {
  return { text, truncated: false };
}

function makeApplyContext(dir) {
  const contexts = [];
  const handlers = new Map();
  const ctx = {
    get(service) {
      if (service === 'workingDirectory') return { get: () => dir };
      return undefined;
    },
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {
          const index = contexts.indexOf(definition);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
  };
  const fire = (event, ...args) => {
    for (const handler of handlers.get(event) || []) handler(...args);
  };
  return { ctx, contexts, handlers, fire };
}

test('work-state config is strict and bounded', () => {
  assert.deepEqual(normalizeConfig({}), {
    enabled: true,
    presets: [],
    includeSubagents: false,
    maxChars: 640,
    maxFiles: 8,
    maxSessions: 32,
    maxFileBytes: 262144,
    maxIssues: 4,
    lint: true,
    verify: true,
    jsCheck: true,
    finishCheck: true,
    checkHint: true,
  });
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, []);
  for (const bad of [
    { unknown: true },
    { enabled: 'yes' },
    { presets: [''] },
    { includeSubagents: 1 },
    { maxChars: 100 },
    { maxFiles: 0 },
    { maxSessions: 0 },
    { maxFileBytes: 1000 },
    { maxIssues: 0 },
    { lint: 'yes' },
    { verify: 1 },
    { jsCheck: 'yes' },
    { finishCheck: 'yes' },
    { checkHint: 'yes' },
  ]) {
    assert.throws(() => normalizeConfig(bad));
  }
});

test('verify-command detection is conservative and covers common runners', () => {
  const label = (command, tool = 'pwsh', extra = {}) => extractVerifyCommand({
    name: tool,
    arguments: { command, ...extra },
  });
  assert.equal(label('npm test --silent'), 'test');
  assert.equal(label('pnpm run lint'), 'lint');
  assert.equal(label('node --test test/a.mjs', 'bash'), 'test');
  assert.equal(label('node --check lib/a.js'), 'check');
  assert.equal(label('python -m pytest -q'), 'test');
  assert.equal(label('tsc --noEmit'), 'typecheck');
  assert.equal(label('npx tsc --noEmit'), 'typecheck');
  assert.equal(label('npx vue-tsc --noEmit'), 'typecheck');
  assert.equal(label('pyright'), 'typecheck');
  assert.equal(label('python -m mypy .'), 'typecheck');
  assert.equal(label('pnpm exec tsc --noEmit'), 'typecheck');
  assert.equal(label('ruff check .'), 'lint');
  assert.equal(label('git diff --check'), 'check');
  assert.equal(label('cargo test --quiet'), 'test');
  assert.equal(label('cd workspace\nnpm test'), 'test');
  // Wrapper/interpreter/flag forms that were previously missed.
  assert.equal(label('uv run pytest -q'), 'test');
  assert.equal(label('uv run --frozen python -m unittest discover'), 'test');
  assert.equal(label('poetry run pytest'), 'test');
  assert.equal(label('pdm run python -m pytest'), 'test');
  assert.equal(label('pipenv run pytest'), 'test');
  assert.equal(label('hatch run test'), 'test');
  assert.equal(label('python -m unittest discover -v'), 'test');
  assert.equal(label('pnpm -r test'), 'test');
  // 0.9.0: --if-present makes a missing script exit 0 without running anything.
  assert.equal(label('pnpm --recursive --if-present test'), undefined);
  assert.equal(label('pnpm --filter pkg test'), 'test');
  assert.equal(label('yarn workspaces run test'), 'test');
  assert.equal(label('CI=1 npm test'), 'test');
  assert.equal(label('NODE_ENV=test pnpm --filter foo run test'), 'test');
  assert.equal(label('pnpm vitest run'), 'test');
  assert.equal(label('pnpm exec jest --runInBand'), 'test');
  assert.equal(label('mvn -q test'), 'test');
  assert.equal(label('./mvnw -q -DskipITs test'), 'test');
  assert.equal(label('mvn -q clean test'), 'test');
  assert.equal(label('gradle --no-daemon test'), 'test');
  assert.equal(label('./gradlew test --info'), 'test');
  assert.equal(label('pnpm -C packages/app test'), 'test');
  assert.equal(label('uv run --extra dev pytest'), 'test');
  assert.equal(label('py -3 -m pytest'), 'test');
  assert.equal(label('python3.11 -m pytest'), 'test');
  assert.equal(label('py -3.11 -m unittest'), 'test');
  assert.equal(label('just test'), 'test');
  // 0.18.0: conditional prefixes are rejected by legacy too.
  assert.equal(label('cd workspace && uv run pytest'), undefined);
  assert.equal(label('echo ok | npm test'), 'test');
  // Redirections are not background separators; pwsh treats backslash as a
  // path character and escapes with backticks, unlike bash.
  assert.equal(label('npm test 2>&1'), 'test');
  assert.equal(label('npm test >out.txt 2>&1'), 'test');
  assert.equal(label('Set-Location "C:\\repo\\"; npm test', 'pwsh'), 'test');
  assert.equal(label('pytest -v'), 'test');
  assert.equal(label('go test -v ./...'), 'test');
  // Mentioning a runner inside data, echo, grep or a commit message is not a
  // verification command, including when the data contains shell separators.
  assert.equal(label('echo "npm test"'), undefined);
  assert.equal(label('echo "x; npm test"'), undefined);
  assert.equal(label('git commit -m "fix; npm test"'), undefined);
  assert.equal(label('git commit -m "CI=1 npm test"'), undefined);
  assert.equal(label('grep pytest results.log'), undefined);
  assert.equal(label('cat uv run pytest'), undefined);
  assert.equal(label('echo `npm test`'), undefined);
  assert.equal(label('FOO=npm test'), undefined);
  // Flags on the runner name, informational invocations and shell exit-code
  // wrappers must not be mistaken for executed evidence.
  assert.equal(label('mvn test-compile'), undefined);
  assert.equal(label('npm run test:prepare'), undefined);
  assert.equal(label('pytest --collect-only'), undefined);
  assert.equal(label('python -m pytest --version'), undefined);
  assert.equal(label('tsc --version'), undefined);
  assert.equal(label('tsc -v'), undefined);
  assert.equal(label('eslint -v'), undefined);
  assert.equal(label('eslint --print-config src/a.js'), undefined);
  assert.equal(label('cargo test --no-run'), undefined);
  assert.equal(label('cargo test -- --list'), undefined);
  assert.equal(label('npx jest --clearCache'), undefined);
  assert.equal(label('go test -list .'), undefined);
  assert.equal(label('go test -c'), undefined);
  assert.equal(label('dotnet test --list-tests'), undefined);
  assert.equal(label('pytest --cache-show'), undefined);
  assert.equal(label('vitest list'), undefined);
  assert.equal(label('npm test || true'), undefined);
  assert.equal(label('npm test; echo ok'), undefined);
  assert.equal(label('npm test | tail'), undefined);
  assert.equal(label('npm test &'), undefined);
  // Comments, here-docs and PowerShell here-strings are data, not commands.
  assert.equal(label('echo hi # && npm test'), undefined);
  assert.equal(label('echo hi # comment\nnpm test'), 'test');
  assert.equal(label('Write-Output ok `\nnpm test', 'pwsh'), undefined);
  assert.equal(label('Write-Output "a`"; npm test"', 'pwsh'), undefined);
  assert.equal(label('Write-Output ok `; npm test', 'pwsh'), undefined);
  assert.equal(label("node <<'EOF'\n&& npm test\nEOF"), undefined);
  assert.equal(label("@'\nprobe && npm test\n'@ | node -", 'pwsh'), undefined);
  assert.equal(label('git status'), undefined);
  assert.equal(label('npm test', 'pwsh', { run_in_background: true }), undefined);
  assert.equal(label('npm test', 'read'), undefined);
});

test('file operations are extracted from write, edit and apply_patch', () => {
  const write = makeExec(makeSession(), 'write', { file_path: 'docs/a.md', content: '# a' });
  const edit = makeExec(makeSession(), 'edit', { file_path: 'lib/a.js', old_string: 'a', new_string: 'b' });
  assert.deepEqual(extractFileOps(write), [{ op: 'write', path: 'docs/a.md' }]);
  assert.deepEqual(extractFileOps(edit), [{ op: 'edit', path: 'lib/a.js' }]);
  const patch = [
    '*** Begin Patch',
    '*** Add File: docs/new.md',
    '+# new',
    '*** Update File: docs/old.md',
    '@@',
    '-a',
    '+b',
    '*** Move to: docs/moved.md',
    '*** Delete File: docs/gone.md',
    '*** End Patch',
  ].join('\n');
  assert.deepEqual(extractPatchOps(patch), [
    { op: 'write', path: 'docs/new.md' },
    { op: 'edit', path: 'docs/moved.md', from: 'docs/old.md' },
    { op: 'delete', path: 'docs/gone.md' },
  ]);
  assert.deepEqual(extractFileOps(makeExec(makeSession(), 'apply_patch', { input: patch })).length, 3);
});

test('write lint reports a broken local link and clears after a clean rewrite', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000 });
  writeFile(dir, 'docs/guide.md', '# Guide\n[missing](not-there.md)\n');
  const exec = makeExec(session, 'write', { file_path: 'docs/guide.md', content: '# Guide\n[missing](not-there.md)\n' });
  assert.equal(observeToolResult(state, exec, success()).kind, 'files');
  let text = buildWorkContext(state.sessions.get('session-1'), state.config);
  assert.match(text, /^\[WORK\] wrote=1 lint=issues:1 files=1 recent=docs\/guide\.md/);
  assert.match(text, /\[LINT\] checked=1 issues=1 docs\/guide\.md:broken-link:2\(not-there\.md\)/);
  writeFile(dir, 'docs/guide.md', '# Guide\n[ok](guide.md)\n');
  observeToolResult(state, exec, success());
  const work = state.sessions.get('session-1');
  text = buildWorkContext(work, state.config);
  assert.match(text, /^\[WORK\] wrote=2 lint=ok files=1/);
  assert.doesNotMatch(text, /\[LINT\]/);
  assert.equal(work.files.get(path.join(dir, 'docs', 'guide.md')).issues.length, 0);
});

test('code edits mark verification stale, failed tests fail, and control/background outcomes are ignored', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let now = 1000;
  const state = createWorkState({}, { now: () => now, syntaxCheck: () => ({ ok: true }) });
  writeFile(dir, 'lib/app.js', 'export const value = 1;\n');
  const codeExec = makeExec(session, 'edit', { file_path: 'lib/app.js', old_string: '1', new_string: '2' });
  observeToolResult(state, codeExec, success());
  let work = state.sessions.get('session-1');
  assert.match(buildWorkContext(work, state.config), /verify=unknown/);

  const testExec = makeExec(session, 'pwsh', { command: 'npm test --silent' });
  now = 2000;
  assert.equal(observeToolResult(state, testExec, shellResult(0)).kind, 'verify');
  assert.match(buildWorkContext(work, state.config), /verify=pass/);

  now = 3000;
  writeFile(dir, 'lib/app.js', 'export const value = 2;\n');
  observeToolResult(state, codeExec, success());
  assert.match(buildWorkContext(work, state.config), /verify=stale/);

  now = 4000;
  observeToolResult(state, testExec, shellResult(1));
  assert.match(buildWorkContext(work, state.config), /verify=fail/);

  const blocked = {
    isError: true,
    error: { message: 'approval rejected', info: { code: 'APPROVAL_REJECTED' } },
  };
  observeToolResult(state, testExec, blocked);
  assert.match(buildWorkContext(work, state.config), /verify=fail/);
  observeToolResult(state, testExec, success({ kind: 'background', jobId: 'j1', cwd: dir }));
  assert.match(buildWorkContext(work, state.config), /verify=fail/);

  now = 5000;
  observeToolResult(state, testExec, shellResult(0));
  assert.match(buildWorkContext(work, state.config), /verify=pass/);
});

test('JS syntax issues and oversized files are reported without claiming a clean check', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'lib/bad.js', 'export const x = ;\n');
  const state = createWorkState({}, {
    now: () => 1,
    syntaxCheck: () => ({ ok: false, line: 1, message: 'Unexpected token ;' }),
  });
  observeToolResult(state, makeExec(session, 'write', { file_path: 'lib/bad.js', content: 'x' }), success());
  const work = state.sessions.get('session-1');
  let text = buildWorkContext(work, state.config);
  assert.match(text, /lint=issues:1/);
  assert.match(text, /lib\/bad\.js:js-syntax:1\(Unexpected token ;\)/);

  const big = 'x'.repeat(20_000);
  writeFile(dir, 'docs/big.md', big);
  const limited = createWorkState({ maxFileBytes: 16_384 }, { now: () => 1 });
  assert.equal(observeToolResult(limited, makeExec(session, 'write', { file_path: 'docs/big.md', content: big }), success()).kind, 'files');
  text = buildWorkContext(limited.sessions.get('session-1'), limited.config);
  assert.match(text, /lint=skipped/);
  assert.doesNotMatch(text, /lint=ok/);
});

test('apply_patch tracks additions, updates and deletions, respects caps, and ignores remote/failed writes', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'docs/old.md', '# old\n');
  writeFile(dir, 'docs/gone.md', '# gone\n');
  writeFile(dir, 'docs/new.md', '# new\n');
  const patch = '*** Begin Patch\n*** Add File: docs/new.md\n+# new\n*** Update File: docs/old.md\n@@\n-# old\n+# old\n*** Delete File: docs/gone.md\n*** End Patch\n';
  const state = createWorkState({ maxFiles: 2 }, { now: () => 1 });
  const result = observeToolResult(state, makeExec(session, 'apply_patch', { input: patch }), success());
  assert.equal(result.kind, 'files');
  const work = state.sessions.get('session-1');
  assert.equal(work.writes, 1);
  assert.equal(work.edits, 2);
  assert.equal(work.files.size, 2);
  assert.equal(work.files.has(path.join(dir, 'docs', 'gone.md')), false);
  assert.deepEqual([...work.files.values()].map((file) => file.display), ['docs/new.md', 'docs/old.md']);

  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/remote.md', content: '# r' }, { host: { id: 'remote' } }), success());
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/failed.md', content: '# f' }), { isError: true, error: { message: 'failed' } });
  assert.equal(work.files.has(path.join(dir, 'docs', 'remote.md')), false);
  assert.equal(work.files.has(path.join(dir, 'docs', 'failed.md')), false);
  assert.equal(work.writes, 1);

  writeFile(dir, 'docs/moved.md', '# moved\n');
  const moveState = createWorkState({}, { now: () => 2 });
  const movePatch = '*** Begin Patch\n*** Update File: docs/old.md\n*** Move to: docs/moved.md\n*** End Patch\n';
  observeToolResult(moveState, makeExec(session, 'apply_patch', { input: movePatch }), success());
  const moved = moveState.sessions.get('session-1');
  assert.equal(moved.edits, 1);
  assert.deepEqual([...moved.files.values()].map((file) => file.display), ['docs/moved.md']);
  assert.match(buildWorkContext(moved, moveState.config), /lint=ok/);
});

test('preset/subagent filtering, LRU sessions, truncation and disable are enforced', (t) => {
  const dir = tempDir(t);
  writeFile(dir, 'docs/a.md', '# a\n');
  const standard = makeSession({ agentPreset: 'standard', cwd: dir });
  const state = createWorkState({ presets: ['zhao-yuanshen'] }, { now: () => 1 });
  assert.equal(observeToolResult(state, makeExec(standard, 'write', { file_path: 'docs/a.md', content: '# a' }), success()).kind, 'ignored');
  const subagent = makeSession({ origin: 'subagent', cwd: dir });
  assert.equal(observeToolResult(state, makeExec(subagent, 'write', { file_path: 'docs/a.md', content: '# a' }), success()).kind, 'ignored');
  const included = createWorkState({ includeSubagents: true }, { now: () => 1 });
  observeToolResult(included, makeExec(subagent, 'write', { file_path: 'docs/a.md', content: '# a' }), success());
  assert.match(buildWorkContext(included.sessions.get('session-1'), included.config), /\[WORK\]/);
  const perception = createWorkState({ includeSubagents: 'perception' }, { now: () => 1 });
  observeToolResult(perception, makeExec(subagent, 'write', { file_path: 'docs/a.md', content: '# a' }), success());
  assert.match(buildWorkContext(perception.sessions.get('session-1'), perception.config), /\[WORK\]/);

  const bounded = createWorkState({ maxSessions: 2, maxChars: 160 }, { now: () => 1 });
  for (let index = 0; index < 3; index += 1) {
    const s = makeSession({ cwd: dir });
    s.id = `session-${index}`;
    writeFile(dir, `docs/note-${index}.md`, `# ${index}\n[bad](missing-${index}.md)\n`);
    observeToolResult(bounded, makeExec(s, 'write', { file_path: `docs/note-${index}.md`, content: 'x' }), success());
  }
  assert.equal(bounded.sessions.size, 2);
  assert.equal(bounded.sessions.has('session-0'), false);
  const text = buildWorkContext(bounded.sessions.get('session-2'), bounded.config);
  assert.ok(text.length <= 160);
});

test('failed verification keeps a sanitized tail and type diagnostics until a pass', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000, syntaxCheck: () => ({ ok: true }) });
  writeFile(dir, 'src/a.ts', 'export const value: number = "x";\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/a.ts', content: 'x' }), success());
  const typecheck = makeExec(session, 'pwsh', { command: 'npx tsc --noEmit' });
  const failed = {
    isError: false,
    content: [],
    value: {
      kind: 'foreground',
      exitCode: 2,
      timedOut: false,
      aborted: false,
      cwd: dir,
      stdout: output([
        'src/a.ts(1,2): warning TS0000: early warning',
        "src/a.ts(2,3): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/a.ts(3,4): error TS2304: Cannot find name 'missingValue'.",
      ].join('\n')),
      stderr: output('\u001b[31mError: token=supersecret123\u001b[0m'),
    },
  };
  const observed = observeToolResult(state, typecheck, failed);
  assert.equal(observed.kind, 'verify');
  assert.equal(observed.status, 'fail');
  assert.equal(observed.diagnostics, 3);
  const work = state.sessions.get('session-1');
  assert.equal(work.verify.exitCode, 2);
  assert.equal(work.verify.tail, "src/a.ts(3,4): error TS2304: Cannot find name 'missingValue'. | Error: token=[redacted]");
  assert.equal(work.verify.diagnostics.length, 3);
  assert.equal(work.verify.diagnosticCount, 3);
  assert.equal(work.verify.diagnostics[0].file, 'src/a.ts');
  assert.equal(work.verify.diagnostics[0].line, 1);
  assert.equal(work.verify.diagnostics[1].code, 'TS2322');
  let text = buildWorkContext(work, state.config);
  assert.match(text, /^\[WORK\].*verify=fail/);
  assert.match(text, /\n\[ERR\] typecheck\(tsc\) exit=2: .*TS2304.*token=\[redacted\]/);
  assert.match(text, /\n\[DIAG\] typecheck count=3 src\/a\.ts:1:2 TS0000 early warning; src\/a\.ts:2:3 TS2322 /);
  assert.ok(text.length <= 640);
  assert.doesNotMatch(text, /supersecret123|\u001b/);
  assert.ok(text.indexOf('[ERR]') < text.indexOf('[DIAG]'));

  observeToolResult(state, typecheck, shellResult(0, { stdout: output(''), stderr: output('') }));
  text = buildWorkContext(work, state.config);
  assert.match(text, /verify=pass/);
  assert.doesNotMatch(text, /\[ERR\]|\[DIAG\]/);
  assert.equal(work.verify.tail, undefined);
  assert.equal(work.verify.diagnostics, undefined);

  const pyright = makeExec(session, 'pwsh', { command: 'pyright' });
  observeToolResult(state, pyright, shellResult(1, {
    stdout: output('pyright_probe.py:4:1 - error: Name "x" is not defined (reportUndefinedVariable)\npyright_probe.py:5:2 - warning: Unused import (reportUnusedImport)'),
    stderr: output(''),
  }));
  assert.equal(work.verify.diagnosticCount, 2);
  assert.equal(work.verify.diagnostics[0].file, 'pyright_probe.py');
  assert.equal(work.verify.diagnostics[0].severity, 'error');
  assert.match(work.verify.diagnostics[0].message, /reportUndefinedVariable/);
  assert.equal(work.verify.diagnostics[1].severity, 'warning');

  const mypy = makeExec(session, 'pwsh', { command: 'python -m mypy .' });
  observeToolResult(state, mypy, shellResult(1, {
    stdout: output('lib/a.py:7: error: Incompatible types in assignment [assignment]'),
    stderr: output(''),
  }));
  assert.equal(work.verify.diagnostics[0].code, 'assignment');
  assert.equal(work.verify.diagnostics[0].file, 'lib/a.py');
  assert.equal(work.verify.diagnostics[0].line, 7);

  observeToolResult(state, typecheck, shellResult(1, {
    stdout: output("src/a.ts:10:5 - error TS2339: Property 'x' does not exist on type 'Y'."),
    stderr: output(''),
  }));
  assert.equal(work.verify.diagnostics[0].code, 'TS2339');
  assert.equal(work.verify.diagnostics[0].line, 10);
  assert.equal(work.verify.diagnostics[0].column, 5);

  observeToolResult(state, typecheck, shellResult(0, { stdout: output(''), stderr: output('') }));
  assert.match(buildWorkContext(work, state.config), /verify=pass/);
  assert.equal(work.verify.tail, undefined);
  assert.equal(work.verify.diagnostics, undefined);
});

test('failure tails are bounded, support error-only outcomes, and treat timeouts as failures', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 10, syntaxCheck: () => ({ ok: true }) });
  const testExec = makeExec(session, 'pwsh', { command: 'npm test --silent' });
  const long = `${'a'.repeat(400)}\n\u001b[31mError: password=hunter2supersecret\u001b[0m`;
  observeToolResult(state, testExec, shellResult(1, { stdout: output('ignored earlier output'), stderr: output(long) }));
  const work = state.sessions.get('session-1');
  assert.ok(work.verify.tail.length <= 180);
  assert.ok(work.verify.tail.startsWith('…'));
  assert.match(work.verify.tail, /password=\[redacted\]/);
  assert.doesNotMatch(work.verify.tail, /hunter2supersecret|\u001b/);

  const errorExec = makeExec(session, 'pwsh', { command: 'pyright' });
  observeToolResult(state, errorExec, {
    isError: true,
    content: [{ type: 'text', text: 'fatal: token=abc12345' }],
    error: { message: 'unused' },
  });
  let text = buildWorkContext(work, state.config);
  assert.match(text, /\[ERR\] typecheck\(pyright\) exit=error: fatal: token=\[redacted\]/);

  observeToolResult(state, errorExec, shellResult(null, { timedOut: true, stdout: output(''), stderr: output('timed out') }));
  text = buildWorkContext(work, state.config);
  assert.match(text, /verify=fail/);
  assert.match(text, /\[ERR\] typecheck\(pyright\) exit=timeout: timed out/);
  assert.equal(work.verify.timedOut, true);

  observeToolResult(state, errorExec, success({ kind: 'background', jobId: 'j1', cwd: dir }));
  assert.match(buildWorkContext(work, state.config), /exit=timeout/);

  observeToolResult(state, testExec, { isError: true, error: { message: 'fatal: api_key=leakleakleak' } });
  text = buildWorkContext(work, state.config);
  assert.match(text, /\[ERR\] test\(npm\) exit=error: fatal: api_key=\[redacted\]/);
});

test('turn stopping steers bounded finish reminders only while work debt is unresolved', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const directState = createWorkState({}, { now: () => 1, syntaxCheck: () => ({ ok: true }) });
  writeFile(dir, 'docs/direct.md', '# Direct\n[missing](missing.md)\n');
  observeToolResult(directState, makeExec(session, 'write', { file_path: 'docs/direct.md', content: 'x' }), success());
  const directReminder = buildFinishCheckMessage(directState.sessions.get('session-1'), directState.config);
  assert.match(directReminder, /^\[zhao finish check\]/);
  assert.match(directReminder, /lint=issues:1/);
  assert.match(directReminder, /\[LINT\]/);

  const { ctx, contexts, handlers, fire } = makeApplyContext(dir);
  const dispose = apply(ctx, { presets: ['zhao-yuanshen'] });
  const steered = [];
  const agent = { id: session.id, session, steer(message) { steered.push(message); } };
  const signal = new AbortController().signal;
  const stop = (turn = 1, extra = {}) => fire('agent/turn-stopping', { agent, turn, signal, ...extra });
  const tool = (toolName, args, result = success()) => fire('tools/result', makeExec(session, toolName, args), result);

  writeFile(dir, 'docs/bad.md', '# Bad\n[missing](missing.md)\n');
  tool('write', { file_path: 'docs/bad.md', content: 'x' });
  stop();
  assert.equal(steered.length, 1);
  assert.equal(steered[0].role, 'user');
  assert.equal(steered[0].source.kind, 'zhao-work');
  assert.match(steered[0].content[0].text, /^\[zhao finish check\]/);
  assert.match(steered[0].content[0].text, /lint=issues:1/);
  assert.match(steered[0].content[0].text, /\[LINT\]/);
  stop();
  assert.equal(steered.length, 1, 'same debt in the same turn is reminded once');

  writeFile(dir, 'src/a.ts', 'export const value: number = "x";\n');
  tool('write', { file_path: 'src/a.ts', content: 'x' });
  tool('pwsh', { command: 'npx tsc --noEmit' }, {
    isError: false,
    content: [],
    value: {
      kind: 'foreground', exitCode: 2, timedOut: false, aborted: false, cwd: dir,
      stdout: output("src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."),
      stderr: output(''),
    },
  });
  stop();
  assert.equal(steered.length, 2);
  assert.match(steered[1].content[0].text, /\[ERR\] typecheck\(tsc\) exit=2: .*TS2322/);
  assert.match(steered[1].content[0].text, /\[DIAG\] typecheck count=1 src\/a\.ts:1:7 TS2322/);

  writeFile(dir, 'src/a.ts', 'export const value: number = 2;\n');
  tool('edit', { file_path: 'src/a.ts', old_string: '1', new_string: '2' });
  stop();
  assert.equal(steered.length, 2, 'the same turn is capped at two reminders');

  stop(2);
  assert.equal(steered.length, 3, 'a fresh turn gets a fresh bounded allowance');

  writeFile(dir, 'docs/bad.md', '# Good\n[ok](bad.md)\n');
  tool('write', { file_path: 'docs/bad.md', content: 'x' });
  tool('pwsh', { command: 'npx tsc --noEmit' }, shellResult(0, { stdout: output(''), stderr: output('') }));
  stop(3);
  assert.equal(steered.length, 3, 'clean lint and a passing verify produce no reminder');

  writeFile(dir, 'docs/again.md', '# Again\n[missing](missing.md)\n');
  tool('write', { file_path: 'docs/again.md', content: 'x' });
  const aborted = new AbortController();
  aborted.abort();
  stop(4, { signal: aborted.signal });
  assert.equal(steered.length, 3, 'an aborted boundary is left alone');
  stop(4);
  assert.equal(steered.length, 4);

  stop(5, { agent: { id: session.id, session } });
  assert.equal(steered.length, 4, 'an agent without steer fails open');

  const standard = makeSession({ agentPreset: 'standard', cwd: dir });
  const standardSteered = [];
  const standardAgent = { id: standard.id, session: standard, steer(message) { standardSteered.push(message); } };
  writeFile(dir, 'docs/standard.md', '# S\n[bad](missing.md)\n');
  fire('tools/result', makeExec(standard, 'write', { file_path: 'docs/standard.md', content: 'x' }), success());
  fire('agent/turn-stopping', { agent: standardAgent, turn: 1, signal });
  assert.equal(standardSteered.length, 0);

  const subagent = makeSession({ origin: 'subagent', cwd: dir });
  const subSteered = [];
  const subAgent = { id: subagent.id, session: subagent, steer(message) { subSteered.push(message); } };
  writeFile(dir, 'docs/sub.md', '# S\n[bad](missing.md)\n');
  fire('tools/result', makeExec(subagent, 'write', { file_path: 'docs/sub.md', content: 'x' }), success());
  fire('agent/turn-stopping', { agent: subAgent, turn: 1, signal });
  assert.equal(subSteered.length, 0);

  dispose();
  assert.equal(contexts.length, 0);
  assert.equal((handlers.get('agent/turn-stopping') || []).length, 0);

  const disabledCtx = makeApplyContext(dir);
  const disabledDispose = apply(disabledCtx.ctx, { finishCheck: false });
  assert.equal((disabledCtx.handlers.get('agent/turn-stopping') || []).length, 0);
  disabledDispose();
});

test('apply registers a required context, filters sessions, clears on disposal and can be disabled', (t) => {
  const dir = tempDir(t);
  const contexts = [];
  const handlers = new Map();
  const ctx = {
    get(service) {
      if (service === 'workingDirectory') return { get: () => dir };
      return undefined;
    },
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {
          const index = contexts.indexOf(definition);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
  };
  const dispose = apply(ctx, { presets: ['zhao-yuanshen'] });
  assert.equal(name, 'zhao-work-state');
  assert.deepEqual([...inject].sort(), ['systemPrompt', 'tools']);
  assert.equal(contexts.length, 1);
  const definition = contexts[0];
  assert.equal(definition.name, 'zhao:work');
  assert.equal(definition.order, 235);
    assert.equal(definition.required, true);
  assert.equal(definition.interpolate, false);
  const session = makeSession({ cwd: dir });
  assert.equal(definition.text({ session }), '');
  writeFile(dir, 'docs/a.md', '# A\n[bad](missing.md)\n');
  for (const handler of handlers.get('tools/result') || []) {
    handler(makeExec(session, 'write', { file_path: 'docs/a.md', content: 'x' }), success());
  }
  assert.match(definition.text({ session }), /\[WORK\].*\[LINT\]/s);
  const standard = makeSession({ agentPreset: 'standard', cwd: dir });
  assert.equal(definition.text({ session: standard }), '');
  const subagent = makeSession({ origin: 'subagent', cwd: dir });
  assert.equal(definition.text({ session: subagent }), '');
  for (const handler of handlers.get('session/disposed') || []) handler(session);
  assert.equal(definition.text({ session }), '');
  dispose();
  assert.equal(contexts.length, 0);
  assert.equal((handlers.get('tools/result') || []).length, 0);
  assert.equal((handlers.get('session/disposed') || []).length, 0);
  assert.equal((handlers.get('agent/turn-stopping') || []).length, 0);

  const disabled = apply(ctx, { enabled: false });
  assert.equal(contexts.length, 0);
  disabled();
  assert.throws(() => apply({}, {}), /requires ctx\.systemPrompt\.context/);
});

test('check=notrun marks a document write only until a successful zhao_check in the same turn', (t) => {
  const dir = tempDir(t);
  const state = createWorkState({}, { now: () => 1000 });
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'docs/note.md', '# note\n');
  writeFile(dir, 'paper/main.tex', '\\section{x}\n');
  writeFile(dir, 'src/a.ts', 'export const x = 1;\n');

  assert.equal(observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/note.md', content: '# note\n' }), success()).kind, 'files');
  const work = state.sessions.get('session-1');
  let text = buildWorkContext(work, state.config);
  assert.match(text, /^\[WORK\] .*recent=docs\/note\.md check=notrun$/m);

  // A failed zhao_check is not a check that ran successfully.
  assert.equal(observeToolResult(state, makeExec(session, 'zhao_check', { op: 'claim:gate' }), { isError: true, error: { message: 'bad input' } }).kind, 'check-error');
  assert.match(buildWorkContext(work, state.config), /check=notrun/);

  // One successful zhao_check clears the hint for this turn; it is not debt.
  assert.equal(observeToolResult(state, makeExec(session, 'zhao_check', { op: 'claim:gate' }), success()).kind, 'check');
  text = buildWorkContext(work, state.config);
  assert.doesNotMatch(text, /check=notrun/);
  assert.equal(buildFinishCheckMessage(work, state.config), '');

  // A new turn resets both halves of the hint.
  assert.equal(observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } }).kind, 'turn-start');
  assert.equal(observeToolResult(state, makeExec(session, 'write', { file_path: 'paper/main.tex', content: '\\section{x}\n' }), success()).kind, 'files');
  assert.match(buildWorkContext(work, state.config), /check=notrun/);
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 3 } });
  // A check earlier in the same turn counts even before the document is written.
  observeToolResult(state, makeExec(session, 'zhao_check', { op: 'math:eval' }), success());
  observeToolResult(state, makeExec(session, 'edit', { file_path: 'docs/note.md', old_string: '# note', new_string: '# note 2' }), success());
  assert.doesNotMatch(buildWorkContext(work, state.config), /check=notrun/);

  // Code-only writes never raise the document hint.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 4 } });
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/a.ts', content: 'export const x = 2;\n' }), success());
  assert.doesNotMatch(buildWorkContext(work, state.config), /check=notrun/);

  // Non-turn events, unknown sessions and disabled config are inert.
  assert.equal(observeSessionEvent(state, session, { type: 'turn/end' }).kind, 'ignored');
  assert.equal(observeSessionEvent(state, { id: 'other-session', header: { agentPreset: 'zhao-yuanshen' } }, { type: 'turn/start' }).kind, 'ignored');
  const quiet = createWorkState({ checkHint: false }, { now: () => 1000 });
  observeToolResult(quiet, makeExec(session, 'write', { file_path: 'docs/note.md', content: '# note\n' }), success());
  assert.doesNotMatch(buildWorkContext(quiet.sessions.get('session-1'), quiet.config), /check=notrun/);
});

test('check cues generalize to last structured verdict, batch counts and malformed calls', (t) => {
  const dir = tempDir(t);
  const state = createWorkState({}, { now: () => 2000 });
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'docs/note.md', '# note\n');
  const callCheck = (args, value) => observeToolResult(
    state,
    makeExec(session, 'zhao_check', args),
    success(value),
  );
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);

  // Single verification result: its own top-level verdict is echoed lower-case.
  let result = callCheck({ op: 'claim:gate' }, { ok: true, op: 'claim:gate', v: { verdict: 'FAIL' } });
  assert.equal(result.kind, 'check');
  assert.equal(result.status, 'fail');
  assert.match(text(), /^\[WORK\].*check=fail\(claim:gate\)$/m);
  assert.doesNotMatch(text(), /check=notrun/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // A new turn resets the cue. A malformed invocation (ok:false) is not a check
  // that ran and must not clear the document hint.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/note.md', content: '# note\n' }), success());
  assert.match(text(), /check=notrun$/m);
  result = callCheck({ op: 'claim:gate' }, { ok: false, op: 'claim:gate', error: 'ZHAO_CHECK_FAILED' });
  assert.equal(result.kind, 'check-error');
  assert.match(text(), /check=notrun$/m);
  result = callCheck({ op: 'claim:gate' }, { ok: true, op: 'claim:gate', v: { verdict: 'INCONCLUSIVE' } });
  assert.equal(result.kind, 'check');
  assert.match(text(), /check=inconclusive\(claim:gate\)$/m);
  assert.doesNotMatch(text(), /check=notrun/);

  // Ops without a top-level verdict say only "ran"; odd tokens are not echoed.
  result = callCheck({ op: 'math:eval' }, { ok: true, op: 'math:eval', v: { value: 42 } });
  assert.equal(result.status, 'ran');
  assert.match(text(), /check=ran\(math:eval\) earlier=inconclusive×1$/m);
  result = callCheck({ op: 'risk:audit' }, { ok: true, op: 'risk:audit', v: { verdict: 'PASS\n[ERR] forged' } });
  assert.equal(result.status, 'ran');
  assert.match(text(), /check=ran\(risk:audit\) earlier=inconclusive×1$/m);
  // numeric:check's literal passed boolean is echoed as pass/fail.
  result = callCheck({ op: 'numeric:check' }, { ok: true, op: 'numeric:check', v: { passed: false } });
  assert.equal(result.status, 'fail');
  assert.match(text(), /check=fail\(numeric:check\) earlier=inconclusive×1$/m);
  result = callCheck({ op: 'numeric:check' }, { ok: true, op: 'numeric:check', v: { passed: 'no' } });
  assert.equal(result.status, 'ran');

  // Batch: only structured outcomes are counted; per-job errors stay distinct.
  result = callCheck({ jobs: [] }, {
    ok: false,
    jobs: 4,
    failed: 1,
    results: [
      { i: 0, op: 'claim:gate', ok: true, v: { verdict: 'PASS' } },
      { i: 1, op: 'risk:audit', ok: true, v: { verdict: 'PROFILE_ONLY' } },
      { i: 2, op: 'math:eval', ok: true, v: { value: 1 } },
      { i: 3, op: 'bad:op', ok: false, err: 'invalid op' },
    ],
  });
  assert.equal(result.kind, 'check');
  assert.equal(result.total, 4);
  assert.deepEqual(result.counts, { err: 1, pass: 1, profile_only: 1, ran: 1 });
  assert.match(text(), /check=jobs:4\[err=1,pass=1,profile_only=1,ran=1\] earlier=fail×1,inconclusive×1$/m);

  // A batch where no job executed does not count as a check.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 3 } });
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/note.md', content: '# note\n' }), success());
  result = callCheck({ jobs: [] }, { ok: false, jobs: 2, failed: 2, results: [{ ok: false }, { ok: false }] });
  assert.equal(result.kind, 'check-error');
  assert.match(text(), /check=notrun$/m);
  // A uniform batch has a compact form.
  result = callCheck({ jobs: [] }, { ok: true, jobs: 2, failed: 0, results: [{ ok: true, v: { verdict: 'PASS' } }, { ok: true, v: { verdict: 'PASS' } }] });
  assert.match(text(), /check=pass\(jobs:2\)$/m);

  // Check-only work still gets a card; a new turn clears it.
  const only = createWorkState({}, { now: () => 3000 });
  const onlyCall = (args, value) => observeToolResult(only, makeExec(session, 'zhao_check', args), success(value));
  assert.equal(buildWorkContext(only.sessions.get('session-1'), only.config), '');
  onlyCall({ op: 'claim:gate' }, { ok: true, op: 'claim:gate', v: { verdict: 'PASS' } });
  assert.equal(buildWorkContext(only.sessions.get('session-1'), only.config), '[WORK] check=pass(claim:gate)');
  observeSessionEvent(only, session, { type: 'turn/start', data: { turn: 4 } });
  assert.equal(buildWorkContext(only.sessions.get('session-1'), only.config), '');

  // Config off silences result cues too; missing result.value stays conservative ("ran").
  const quiet = createWorkState({ checkHint: false }, { now: () => 4000 });
  observeToolResult(quiet, makeExec(session, 'zhao_check', { op: 'claim:gate' }), success({ ok: true, op: 'claim:gate', v: { verdict: 'FAIL' } }));
  assert.equal(buildWorkContext(quiet.sessions.get('session-1'), quiet.config), '');
  const legacy = createWorkState({}, { now: () => 5000 });
  const legacyResult = observeToolResult(legacy, makeExec(session, 'zhao_check', { op: 'math:eval' }), success({ ok: true }));
  assert.equal(legacyResult.kind, 'check');
  assert.match(buildWorkContext(legacy.sessions.get('session-1'), legacy.config), /^\[WORK\] check=ran\(math:eval\)$/);
});

test('apply wires session/event so turn/start resets the check hint and disposal removes the listener', (t) => {
  const dir = tempDir(t);
  const h = makeApplyContext(dir);
  const dispose = apply(h.ctx, { presets: ['zhao-yuanshen'] });
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'docs/a.md', '# A\n');
  h.fire('tools/result', makeExec(session, 'write', { file_path: 'docs/a.md', content: '# A\n' }), success());
  const text = () => h.contexts[0].text({ session });
  assert.match(text(), /check=notrun/);
  h.fire('tools/result', makeExec(session, 'zhao_check', { op: 'cite:check' }), success());
  assert.doesNotMatch(text(), /check=notrun/);
  h.fire('session/event', session, { type: 'turn/start', data: { turn: 9 } });
  assert.doesNotMatch(text(), /check=notrun/);
  assert.equal((h.handlers.get('session/event') || []).length, 1);
  dispose();
  assert.equal((h.handlers.get('session/event') || []).length, 0);
});

test('check cues mark prior after observed writes and keep earlier attention per turn', (t) => {
  const dir = tempDir(t);
  const state = createWorkState({}, { now: () => 2000 });
  const session = makeSession({ cwd: dir });
  writeFile(dir, 'docs/a.md', '# A\n');
  const check = (op, value, extra = {}) => observeToolResult(
    state,
    makeExec(session, 'zhao_check', { op, ...extra }),
    success({ ok: true, op, ...value }),
  );
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const file = (tool, args, result = success(), extra = {}) => observeToolResult(
    state, makeExec(session, tool, args, extra), result,
  );
  const edit = (oldString, newString) => {
    writeFile(dir, 'docs/a.md', '# A\n\nchanged\n');
    return file('edit', { file_path: 'docs/a.md', old_string: oldString, new_string: newString });
  };

  file('write', { file_path: 'docs/a.md', content: '# A\n' });
  assert.match(text(), /check=notrun$/m);
  check('claim:gate', { v: { verdict: 'FAIL' } });
  assert.match(text(), /check=fail\(claim:gate\)$/m);

  // The only unfavourable result is retained when an unrelated computation
  // supersedes it; that computation itself is not labeled a failure.
  check('math:eval', { v: { value: 4 } });
  assert.match(text(), /check=ran\(math:eval\) earlier=fail×1$/m);

  // Failed or remote writes are not observed mutations and do not make the
  // check look stale. A successful observed edit does, without claiming that
  // the check covered any particular artifact.
  file('edit', { file_path: 'docs/a.md', old_string: 'x', new_string: 'y' }, { isError: true, error: { message: 'failed' } });
  file('write', { file_path: 'docs/a.md', content: '# remote' }, success(), { host: { id: 'remote' } });
  assert.match(text(), /check=ran\(math:eval\) earlier=fail×1$/m);
  edit('# A', '# A\n\nchanged');
  assert.match(text(), /check=prior:ran\(math:eval\) earlier=fail×1$/m);

  // A fresh check after the write is current again; earlier attention survives.
  check('claim:gate', { v: { verdict: 'PASS' } });
  assert.match(text(), /check=pass\(claim:gate\) earlier=fail×1$/m);
  edit('# A\n\nchanged', '# A\n\nchanged again');
  assert.match(text(), /check=prior:pass\(claim:gate\) earlier=fail×1$/m);

  // Inconclusive is preserved as unresolved attention, not mislabeled fail.
  check('claim:gate', { v: { verdict: 'INCONCLUSIVE' } });
  assert.match(text(), /check=inconclusive\(claim:gate\) earlier=fail×1$/m);
  check('claim:gate', { v: { verdict: 'PASS' } });
  assert.match(text(), /check=pass\(claim:gate\) earlier=fail×1,inconclusive×1$/m);

  // Positive results and neutral computations never accumulate as earlier.
  check('claim:gate', { v: { verdict: 'PASS' } });
  assert.match(text(), /check=pass\(claim:gate\) earlier=fail×1,inconclusive×1$/m);
  check('math:eval', { v: { value: 1 } });
  check('math:eval', { v: { value: 2 } });
  assert.match(text(), /check=ran\(math:eval\) earlier=fail×1,inconclusive×1$/m);
  assert.ok(text().length <= 640);

  // A new turn forgets both the prior check and the earlier tally.
  assert.equal(observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 9 } }).kind, 'turn-start');
  assert.doesNotMatch(text(), /check=/);
  file('write', { file_path: 'docs/a.md', content: '# A\n' });
  assert.match(text(), /check=notrun$/m);
  assert.doesNotMatch(text(), /prior:|earlier=/);

  // Failed checks neither clear notrun nor change the stored current result.
  check('claim:gate', { v: { verdict: 'PASS' } });
  const failedCheck = observeToolResult(
    state,
    makeExec(session, 'zhao_check', { op: 'claim:gate' }),
    success({ ok: false, op: 'claim:gate', error: 'bad input' }),
  );
  assert.equal(failedCheck.kind, 'check-error');
  assert.match(text(), /check=pass\(claim:gate\)$/m);

  // checkHint:false suppresses prior/earlier as well as notrun.
  const quiet = createWorkState({ checkHint: false }, { now: () => 3000 });
  const quietSession = makeSession({ cwd: dir });
  writeFile(dir, 'docs/q.md', '# Q\n');
  observeToolResult(quiet, makeExec(quietSession, 'write', { file_path: 'docs/q.md', content: '# Q\n' }), success());
  observeToolResult(quiet, makeExec(quietSession, 'zhao_check', { op: 'claim:gate' }), success({ ok: true, op: 'claim:gate', v: { verdict: 'PASS' } }));
  writeFile(dir, 'docs/q.md', '# Q changed\n');
  observeToolResult(quiet, makeExec(quietSession, 'edit', { file_path: 'docs/q.md', old_string: '# Q', new_string: '# Q changed' }), success());
  assert.doesNotMatch(buildWorkContext(quiet.sessions.get('session-1'), quiet.config), /check=|prior:|earlier=/);
});

test('batch attention counts canonicalize job errors and bound the earlier suffix', (t) => {
  const dir = tempDir(t);
  const state = createWorkState({}, { now: () => 4000 });
  const session = makeSession({ cwd: dir });
  const check = (value) => observeToolResult(
    state, makeExec(session, 'zhao_check', { jobs: [] }), success(value),
  );
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const verdicts = [
    'FAIL', 'INVALID', 'PREMISES-CONTRADICTION', 'INCONSISTENT',
    'ILL_FORMED', 'UNSUPPORTED', 'ERROR', 'INCONCLUSIVE',
  ];
  const results = verdicts.map((verdict, index) => ({
    i: index, op: index % 2 ? 'logic:check' : 'claim:gate', ok: true, v: { verdict },
  }));
  results.push({ i: results.length, op: 'bad:op', ok: false, err: 'bad input' });
  const observed = check({ ok: false, jobs: results.length, failed: 1, results });
  assert.equal(observed.kind, 'check');
  assert.equal(observed.mode, 'batch');
  assert.equal(observed.counts.error, 1);
  assert.equal(observed.counts.err, 1);
  const first = text();
  assert.match(first, /check=jobs:9\[err=1,error=1,/);
  assert.ok(first.length <= 640);

  check({ ok: true, op: 'math:eval', v: { value: 1 } });
  const second = text();
  assert.match(second, /check=ran\(math:eval\) earlier=fail×1,invalid×1,premises-contradiction×1,other×4$/m);
  // The suffix is bounded to three named outcomes plus one aggregate; the
  // current result stays intact and the card stays well below its budget.
  // Unexecuted job errors (err/error) are not retroactively retained as a
  // verdict, and raw positive/neutral keys never enter the tally.
  assert.doesNotMatch(second, /earlier=[^\n]*(?:error|err|ran|ill_formed|unsupported|inconclusive)/);
  assert.ok(second.length <= 640);
  assert.ok(second.length - first.length < 110);

  // A uniform batch keeps the compact form across a staleness marker too.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  check({ ok: true, jobs: 2, results: [{ ok: true, v: { verdict: 'PASS' } }, { ok: true, v: { verdict: 'PASS' } }] });
  assert.equal(text(), '[WORK] check=pass(jobs:2)');
  writeFile(dir, 'docs/after-batch.md', '# After\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/after-batch.md', content: '# After\n' }), success());
  assert.match(text(), /check=prior:pass\(jobs:2\)$/m);
});

test('tight WORK budgets keep the current check cue syntactically intact', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxChars: 160, maxFiles: 8 }, { now: () => 6000, syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const check = (op, value) => observeToolResult(
    state, makeExec(session, 'zhao_check', { op }), success({ ok: true, op, ...value }),
  );
  // Several long tracked names make recent= large.
  for (let index = 0; index < 8; index += 1) {
    const rel = `docs/feedback-section-with-long-name-${index}.md`;
    writeFile(dir, rel, `# ${index}\n`);
    observeToolResult(state, makeExec(session, 'write', { file_path: rel, content: `# ${index}\n` }), success());
  }
  // An earlier passing verification makes verify=prior:pass after turn/start.
  observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  check('claim:gate', { v: { verdict: 'FAIL' } });
  const results = ['FAIL', 'INVALID', 'PREMISES-CONTRADICTION', 'INCONSISTENT', 'ILL_FORMED', 'UNSUPPORTED', 'INCONCLUSIVE']
    .map((verdict, index) => ({ i: index, op: 'claim:gate', ok: true, v: { verdict } }));
  results.push({ i: results.length, op: 'claim:gate', ok: true, v: { verdict: 'PASS' } });
  results.push({ i: results.length, op: 'bad:op', ok: false, err: 'bad input' });
  // Replace the previous single with a wide batch in the same turn, then make
  // the batch prior by an observed edit. Earlier attention is present too.
  const wide = observeToolResult(state, makeExec(session, 'zhao_check', { jobs: [] }), success({
    ok: false, jobs: 9, failed: 1, results,
  }));
  assert.equal(wide.kind, 'check');
  const rel = 'docs/feedback-section-with-long-name-7.md';
  writeFile(dir, rel, '# 7 changed\n');
  observeToolResult(state, makeExec(session, 'edit', { file_path: rel, old_string: '# 7', new_string: '# 7 changed' }), success());
  const tight = text();
  assert.ok(tight.length <= 160, `length ${tight.length}: ${tight}`);
  const header = tight.split('\n')[0];
  assert.match(header, /^\[WORK\] wrote=8 edited=1 verify=prior:pass\(test\) lint=ok files=8 /);
  // earlier was shed atomically first; the current result and its closing ]
  // survive, and the header is not tail-truncated mid-token.
  assert.doesNotMatch(header, /earlier=/);
  assert.match(header, /check=prior:jobs:9\[(?:[a-z_-]+=\d+,?)+other=\d+\]$/);
  assert.ok(!header.endsWith('…'));

  // A single rich cue with room for earlier retains the whole suffix.
  const single = createWorkState({ maxChars: 160 }, { now: () => 7000 });
  const singleSession = { ...makeSession({ cwd: dir }), id: 'session-2' };
  writeFile(dir, 'docs/s.md', '# S\n');
  observeToolResult(single, makeExec(singleSession, 'write', { file_path: 'docs/s.md', content: '# S\n' }), success());
  observeToolResult(single, makeExec(singleSession, 'zhao_check', { op: 'claim:gate' }), success({ ok: true, op: 'claim:gate', v: { verdict: 'FAIL' } }));
  observeToolResult(single, makeExec(singleSession, 'zhao_check', { op: 'claim:gate' }), success({ ok: true, op: 'claim:gate', v: { verdict: 'PASS' } }));
  writeFile(dir, 'docs/s.md', '# S changed\n');
  observeToolResult(single, makeExec(singleSession, 'edit', { file_path: 'docs/s.md', old_string: '# S', new_string: '# S changed' }), success());
  const singleText = buildWorkContext(single.sessions.get('session-2'), single.config);
  assert.ok(singleText.length <= 160);
  assert.match(singleText.split('\n')[0], /check=prior:pass\(claim:gate\) earlier=fail×1$/);
});

test('cross-turn verify cues are marked prior without changing debt semantics', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 5000, syntaxCheck: () => ({ ok: true }) });
  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const edit = () => {
    writeFile(dir, 'src/app.js', 'export const value = 2;\n');
    return observeToolResult(
      state,
      makeExec(session, 'edit', { file_path: 'src/app.js', old_string: '1', new_string: '2' }),
      success(),
    );
  };
  const run = (command, exitCode) => observeToolResult(
    state, makeExec(session, 'pwsh', { command }), shellResult(exitCode),
  );

  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/app.js', content: 'x' }), success());
  assert.match(text(), /verify=unknown/);
  assert.equal(run('uv run pytest -q', 0).kind, 'verify');
  assert.equal(work().verify.turnEpoch, 0);
  assert.match(text(), /verify=pass/);
  assert.doesNotMatch(text(), /verify=prior:/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // A new turn does not claim this turn's verification: old pass is marked
  // prior. It is still only history and does not create finish-check debt.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  assert.equal(work().turnEpoch, 1);
  assert.match(text(), /verify=prior:pass/);
  assert.doesNotMatch(text(), /verify=pass\b/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // Editing code after an old pass makes it stale (not a fresh pass).
  edit();
  assert.match(text(), /verify=stale/);
  assert.doesNotMatch(text(), /verify=prior:pass/);
  assert.match(buildFinishCheckMessage(work(), state.config), /verify=stale/);

  // A failure in this turn is current; across the next boundary it remains
  // unresolved debt and its evidence stays visible, but is marked prior.
  assert.equal(run('poetry run pytest', 1).kind, 'verify');
  assert.match(text(), /verify=fail/);
  assert.doesNotMatch(text(), /verify=prior:fail/);
  assert.match(text(), /\[ERR\] test\(pytest\) exit=1/);
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 3 } });
  assert.equal(work().turnEpoch, 2);
  assert.match(text(), /verify=prior:fail/);
  assert.match(text(), /\[ERR\] test\(pytest\) exit=1/);
  const reminder = buildFinishCheckMessage(work(), state.config);
  assert.match(reminder, /Unresolved before finishing: verify=fail/);
  assert.match(reminder, /verify=prior:fail/);

  // A different command of the same class in this turn is newer evidence but
  // does not prove the failed invocation's scope now passes: the prior
  // failure and its evidence stay until the same command is rerun.
  assert.equal(run('CI=1 pnpm -r test', 0).kind, 'verify');
  assert.match(text(), /verify=prior:fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(pytest\) exit=1/);
  assert.match(buildFinishCheckMessage(work(), state.config), /verify=fail/);
  // Rerunning the failed command and passing restores an unqualified pass in
  // the current turn.
  assert.equal(run('poetry run pytest', 0).kind, 'verify');
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /verify=prior:/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');
});

test('check prior tracks observed order across first document writes, code edits and deletes', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 8000, syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const check = (value) => observeToolResult(
    state, makeExec(session, 'zhao_check', { op: 'claim:gate' }), success({ ok: true, op: 'claim:gate', ...value }),
  );
  const file = (tool, args, result = success()) => observeToolResult(state, makeExec(session, tool, args), result);

  // A check before the turn's first document write is not "notrun": it ran,
  // but it predates the observed write and is therefore marked prior.
  check({ v: { verdict: 'PASS' } });
  assert.match(text(), /^\[WORK\] check=pass\(claim:gate\)$/);
  writeFile(dir, 'docs/first.md', '# First\n');
  file('write', { file_path: 'docs/first.md', content: '# First\n' });
  assert.match(text(), /check=prior:pass\(claim:gate\)$/m);
  assert.doesNotMatch(text(), /check=notrun|earlier=/);

  // The same conservative order marker applies to any observed mutation,
  // including code edits and deletes; it is not an artifact-coverage claim.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  file('write', { file_path: 'src/app.js', content: 'x' });
  assert.match(text(), /verify=unknown/);
  assert.doesNotMatch(text(), /check=/);
  check({ v: { verdict: 'PASS' } });
  assert.match(text(), /check=pass\(claim:gate\)$/m);
  assert.equal(observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0)).kind, 'verify');
  assert.match(text(), /verify=pass/);
  writeFile(dir, 'src/app.js', 'export const value = 2;\n');
  file('edit', { file_path: 'src/app.js', old_string: '1', new_string: '2' });
  assert.match(text(), /check=prior:pass\(claim:gate\)$/m);
  assert.match(text(), /verify=stale/);

  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 3 } });
  check({ v: { verdict: 'PASS' } });
  assert.match(text(), /check=pass\(claim:gate\)$/m);
  writeFile(dir, 'docs/first.md', '');
  file('apply_patch', { input: '*** Begin Patch\n*** Delete File: docs/first.md\n*** End Patch\n' });
  assert.match(text(), /check=prior:pass\(claim:gate\)$/m);
  // A failed delete is not an observed mutation.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 4 } });
  check({ v: { verdict: 'PASS' } });
  file('apply_patch', { input: '*** Begin Patch\n*** Delete File: docs/nope.md\n*** End Patch\n' }, { isError: true, error: { message: 'nope' } });
  assert.match(text(), /check=pass\(claim:gate\)$/m);
  assert.doesNotMatch(text(), /prior:/);
});
