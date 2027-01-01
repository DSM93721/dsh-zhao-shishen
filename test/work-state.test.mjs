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
  assert.equal(label('echo "npm test"'), undefined);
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
    { op: 'edit', path: 'docs/moved.md' },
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
  assert.match(text, /\n\[ERR\] typecheck exit=2: .*TS2304.*token=\[redacted\]/);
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
  assert.match(text, /\[ERR\] typecheck exit=error: fatal: token=\[redacted\]/);

  observeToolResult(state, errorExec, shellResult(null, { timedOut: true, stdout: output(''), stderr: output('timed out') }));
  text = buildWorkContext(work, state.config);
  assert.match(text, /verify=fail/);
  assert.match(text, /\[ERR\] typecheck exit=timeout: timed out/);
  assert.equal(work.verify.timedOut, true);

  observeToolResult(state, errorExec, success({ kind: 'background', jobId: 'j1', cwd: dir }));
  assert.match(buildWorkContext(work, state.config), /exit=timeout/);

  observeToolResult(state, testExec, { isError: true, error: { message: 'fatal: api_key=leakleakleak' } });
  text = buildWorkContext(work, state.config);
  assert.match(text, /\[ERR\] test exit=error: fatal: api_key=\[redacted\]/);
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
  assert.match(steered[1].content[0].text, /\[ERR\] typecheck exit=2: .*TS2322/);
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
