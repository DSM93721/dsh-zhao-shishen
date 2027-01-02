import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  inspectScars,
  observeToolResult,
  scarSenseSummary,
  shellOutcomeOf,
} from '../lib/immune.js';

function makeSession(id = 'shell-sensor-session', header = {}) {
  return { id, header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header } };
}
function execOf(session, name, args) {
  return { name, arguments: args, agent: { id: session.id, session } };
}
// Mirrors the real DSH pwsh/bash foreground output envelope observed live:
// the tool call itself succeeded (isError:false) even when exitCode is 1.
function foreground(exitCode, extra = {}, text = {}) {
  return {
    isError: false,
    content: [{ type: 'text', text: `[exit code: ${exitCode}]` }],
    value: {
      kind: 'foreground',
      cwd: 'C:\\probe',
      exitCode,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 120_000,
      stdout: { text: text.stdout ?? '', truncated: false },
      stderr: { text: text.stderr ?? '', truncated: false },
      ...extra,
    },
  };
}
function toolFailure(code = 'FS_NOT_FOUND', message = 'not found') {
  return { isError: true, error: { message, info: { name: 'ProbeError', code } }, content: [] };
}
function clockState(extra = {}) {
  const clock = { now: 1_000 };
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000, ...extra }, { now: () => clock.now });
  return { state, clock };
}
const pwsh = (command, extra = {}) => ({ description: 'Run checks', command, ...extra });

test('shellOutcomeOf classifies structured foreground fields only', () => {
  assert.deepEqual(shellOutcomeOf(foreground(1)), { kind: 'failure', code: 'EXIT_1' });
  assert.deepEqual(shellOutcomeOf(foreground(-1073741510)), { kind: 'failure', code: 'EXIT_-1073741510' });
  assert.deepEqual(shellOutcomeOf(foreground(0)), { kind: 'success' });
  assert.deepEqual(shellOutcomeOf(foreground(1, { timedOut: true })), { kind: 'failure', code: 'TIMEOUT' });
  assert.deepEqual(shellOutcomeOf(foreground(null, { timedOut: true })), { kind: 'failure', code: 'TIMEOUT' });
  assert.deepEqual(shellOutcomeOf(foreground(null, { signal: 'SIGKILL' })), { kind: 'failure', code: 'SIGNAL_SIGKILL' });
  assert.deepEqual(shellOutcomeOf(foreground(null)), { kind: 'failure', code: 'NO_EXIT' });
  assert.deepEqual(shellOutcomeOf(foreground(0, { signal: 'sig term\n' })), { kind: 'failure', code: 'SIGNAL_SIGTERM' });
  // DSH renders a signal as authoritative over a numeric exit code.
  assert.deepEqual(shellOutcomeOf(foreground(1, { signal: 'SIGKILL' })), { kind: 'failure', code: 'SIGNAL_SIGKILL' });
  assert.deepEqual(shellOutcomeOf(foreground(137, { signal: 'SIGKILL' })), { kind: 'failure', code: 'SIGNAL_SIGKILL' });
  // Sandbox policy denials / runner failures mean the command did not run
  // normally: control, never a strike and never a success.
  assert.deepEqual(shellOutcomeOf(foreground(1, { sandbox: { mode: 'read-only', denied: true } })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(1, { sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(0, { sandbox: { mode: 'read-only', denied: true } })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(1, { sandbox: { mode: 'danger-full-access', denied: false, enforcement: 'runner' } })), { kind: 'failure', code: 'EXIT_1' });
  assert.deepEqual(shellOutcomeOf(foreground(2, { aborted: true })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(null, { stopped: 'killed by user' })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(0, { stopped: true })), { kind: 'control' });
  assert.deepEqual(shellOutcomeOf(foreground(0, { stopped: '' })), { kind: 'success' });
  assert.deepEqual(shellOutcomeOf(foreground(0, { stopped: false })), { kind: 'success' });
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { kind: 'background', jobId: 'j1' } }), { kind: 'incomplete' });
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { kind: 'promoted', jobId: 'j2', timeoutMs: 10 } }), { kind: 'incomplete' });
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { kind: 'future-shape', exitCode: 0 } }), { kind: 'incomplete' });
  // Alternate envelope without kind but with an exit status is still structured.
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { exitCode: 3, signal: null, timedOut: false, aborted: false } }), { kind: 'failure', code: 'EXIT_3' });
  assert.equal(shellOutcomeOf({ isError: false, value: { ok: true } }), undefined);
  assert.equal(shellOutcomeOf({ isError: false }), undefined);
  // Rendered-text-only shell variants (persistent terminals) have no structured
  // exit status: incomplete, never legacy "success".
  assert.deepEqual(shellOutcomeOf({ isError: false, value: 'output\n[exit code: 1]' }), { kind: 'incomplete' });
  assert.deepEqual(shellOutcomeOf({ isError: false, value: '' }), { kind: 'incomplete' });
  // Malformed numeric shapes are never guessed into success or failure.
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { kind: 'foreground', exitCode: '1' } }), { kind: 'incomplete' });
  assert.deepEqual(shellOutcomeOf({ isError: false, value: { kind: 'foreground', exitCode: 1.5 } }), { kind: 'incomplete' });
  const hostile = { isError: false, get value() { throw new Error('boom'); } };
  assert.deepEqual(shellOutcomeOf(hostile), { kind: 'unreadable' });
  const hostileField = { isError: false, value: { kind: 'foreground', get exitCode() { throw new Error('boom'); } } };
  assert.deepEqual(shellOutcomeOf(hostileField), { kind: 'unreadable' });
  const hostileSandbox = { isError: false, value: { kind: 'foreground', exitCode: 0, signal: null, timedOut: false, aborted: false, get sandbox() { throw new Error('boom'); } } };
  assert.deepEqual(shellOutcomeOf(hostileSandbox), { kind: 'unreadable' });
});

test('real pwsh exit-1 results arm one family even though isError is false', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  const first = execOf(s, 'pwsh', pwsh('npm test', { description: 'Run the test suite' }));
  const second = execOf(s, 'pwsh', pwsh('npm  test', { description: 'Retry the tests' }));
  const third = execOf(s, 'pwsh', pwsh(' npm   test ', { description: 'One more attempt' }));
  const firstOutcome = observeToolResult(state, first, foreground(1));
  assert.equal(firstOutcome.kind, 'recorded');
  assert.equal(firstOutcome.strikes, 1);
  assert.match(firstOutcome.key, /^[0-9a-f]{64}$/);
  clock.now += 1_000;
  assert.equal(observeToolResult(state, second, foreground(1)).kind, 'armed');
  let scars = inspectScars(state, s);
  assert.equal(scars.length, 1);
  assert.equal(scars[0].tool, 'pwsh');
  assert.equal(scars[0].errorCode, 'EXIT_1');
  assert.equal(scars[0].errorMessage, '');
  assert.equal(scars[0].strikes, 2);
  assert.equal(scars[0].forms, 2);
  assert.equal(scars[0].blocked, true);
  const denied = checkBeforeTool(state, third);
  assert.equal(denied?.kind, 'deny');
  assert.equal(denied.info.code, 'ZHAO_SCAR_BLOCKED');
  assert.match(denied.reason, /同一 pwsh 命令/);
  assert.match(denied.reason, /已失败 2 次（2 种写法）（EXIT_1）/);
  const summary = scarSenseSummary(state, s);
  assert.equal(summary.count, 1);
  assert.equal(summary.blocked, 1);
  assert.deepEqual(Object.keys(summary.entries[0]).sort(), ['blocked', 'blockedForSec', 'lastAt', 'strikes', 'tool']);
  assert.equal(summary.entries[0].tool, 'pwsh');
});

test('only a normal foreground exit 0 clears the whole shell family', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  observeToolResult(state, execOf(s, 'pwsh', pwsh('npm test', { description: 'a' })), foreground(1));
  observeToolResult(state, execOf(s, 'pwsh', pwsh('npm  test', { description: 'b' })), foreground(1));
  const target = execOf(s, 'pwsh', pwsh('npm test ', { description: 'fixed' }));
  assert.equal(checkBeforeTool(state, target)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  clock.now += 2_000;
  const done = observeToolResult(state, target, foreground(0));
  assert.equal(done.kind, 'cleared');
  assert.equal(inspectScars(state, s).length, 0);
  assert.equal(checkBeforeTool(state, target), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);
});

test('timeouts, signals, missing exit status and bash are failures with structured codes', () => {
  const cases = [
    ['pwsh', 'npm run slow', foreground(null, { timedOut: true }), 'TIMEOUT'],
    ['pwsh', 'Get-Item C:\\x', foreground(null, { signal: 'SIGKILL' }), 'SIGNAL_SIGKILL'],
    ['bash', 'make check', foreground(null), 'NO_EXIT'],
    ['bash', 'make check', foreground(2), 'EXIT_2'],
    ['pwsh', 'cmd /c exit 9001', foreground(-1073741510), 'EXIT_-1073741510'],
  ];
  for (const [tool, command, result, code] of cases) {
    const s = makeSession(`sig-${code}`);
    const { state } = clockState();
    const args = { description: 'Run command', command };
    const e = execOf(s, tool, args);
    assert.equal(observeToolResult(state, e, result).kind, 'recorded', code);
    assert.equal(observeToolResult(state, e, result).kind, 'armed', code);
    const scar = inspectScars(state, s)[0];
    assert.equal(scar.errorCode, code);
    assert.equal(scar.errorMessage, '');
    assert.ok(scar.errorCode.length <= 40);
    const denied = checkBeforeTool(state, e);
    assert.equal(denied?.info?.code, 'ZHAO_SCAR_BLOCKED');
    assert.ok(denied.reason.includes(`（${code}）`));
  }
});

test('control and incomplete envelopes neither arm a fresh shell scar nor clear an armed one', () => {
  const variants = [
    ['aborted', foreground(null, { aborted: true }), 'ignored-control'],
    ['stopped', foreground(1, { stopped: 'killed by user' }), 'ignored-control'],
    ['sandbox-denied', foreground(1, { sandbox: { mode: 'read-only', denied: true } }), 'ignored-control'],
    ['sandbox-runner-failed', foreground(1, { sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } }), 'ignored-control'],
    ['sandbox-preparation-failed', { isError: true, content: [], error: { message: 'sandbox setup failed', info: { name: 'SandboxPreparationError', code: 'SANDBOX_PREPARATION_FAILED' } } }, 'ignored-control'],
    ['sandbox-invalid-temp-root', { isError: true, content: [], error: { message: 'bad temp root', info: { name: 'SandboxPreparationError', code: 'SANDBOX_INVALID_TEMP_ROOT' } } }, 'ignored-control'],
    ['sandbox-escalation-rejected', { isError: true, content: [], error: { message: 'user rejected', info: { name: 'HarnessError', code: 'SANDBOX_ESCALATION_REJECTED' } } }, 'ignored-control'],
    ['sandbox-escalation-cancelled', { isError: true, content: [], error: { message: 'cancelled', info: { name: 'HarnessError', code: 'SANDBOX_ESCALATION_CANCELLED' } } }, 'ignored-control'],
    ['sandbox-escalation-unavailable', { isError: true, content: [], error: { message: 'no channel', info: { name: 'HarnessError', code: 'SANDBOX_ESCALATION_UNAVAILABLE' } } }, 'ignored-control'],
    ['background', { isError: false, content: [], value: { kind: 'background', jobId: 'j1', cwd: 'C:\\probe' } }, 'ignored-incomplete'],
    ['promoted', { isError: false, content: [], value: { kind: 'promoted', jobId: 'j2', cwd: 'C:\\probe', timeoutMs: 10, output: '' } }, 'ignored-incomplete'],
    ['rendered-string', { isError: false, content: [], value: 'Get-Item: missing\n[exit code: 1]' }, 'ignored-incomplete'],
    ['future-shape', { isError: false, content: [], value: { kind: 'future-shape', exitCode: 0 } }, 'ignored-incomplete'],
    ['malformed', { isError: false, content: [], value: { kind: 'foreground', exitCode: '1' } }, 'ignored-incomplete'],
    ['unreadable', { isError: false, get value() { throw new Error('boom'); } }, 'ignored-incomplete'],
  ];
  for (const [label, result, expectedKind] of variants) {
    const fresh = makeSession(`fresh-${label}`);
    const { state } = clockState();
    const e = execOf(fresh, 'pwsh', pwsh('npm test'));
    assert.equal(observeToolResult(state, e, result).kind, expectedKind, label);
    assert.equal(observeToolResult(state, e, result).kind, expectedKind, label);
    assert.equal(inspectScars(state, fresh).length, 0, label);
    assert.equal(checkBeforeTool(state, e), undefined, label);

    const armedSession = makeSession(`armed-${label}`);
    const { state: armed } = clockState();
    const a = execOf(armedSession, 'pwsh', pwsh('npm test'));
    observeToolResult(armed, a, foreground(1));
    observeToolResult(armed, a, foreground(1));
    assert.equal(checkBeforeTool(armed, a)?.info?.code, 'ZHAO_SCAR_BLOCKED', label);
    assert.equal(observeToolResult(armed, a, result).kind, expectedKind, label);
    assert.equal(inspectScars(armed, armedSession)[0].strikes, 2, label);
    assert.equal(checkBeforeTool(armed, a)?.info?.code, 'ZHAO_SCAR_BLOCKED', label);
  }
});

test('legacy isError semantics for mocks and non-shell tools are unchanged', () => {
  // Old offline mocks: pwsh with isError:true failure, then opaque success value.
  {
    const s = makeSession('legacy-pwsh');
    const { state } = clockState();
    const e = execOf(s, 'pwsh', pwsh('npm test'));
    const mockError = toolFailure('EXIT_1', 'command failed');
    assert.equal(observeToolResult(state, e, mockError).kind, 'recorded');
    assert.equal(observeToolResult(state, e, mockError).kind, 'armed');
    assert.equal(inspectScars(state, s)[0].errorCode, 'EXIT_1');
    // No structured shell envelope (value:{ok:true}) keeps the legacy rule:
    // a non-isError result is a success that clears the scar.
    assert.equal(observeToolResult(state, e, { isError: false, content: [], value: { ok: true } }).kind, 'cleared');
    assert.equal(inspectScars(state, s).length, 0);
  }
  // Structured control errors still win over any attached foreground value.
  {
    const s = makeSession('control-iserror');
    const { state } = clockState();
    const e = execOf(s, 'pwsh', pwsh('npm test'));
    for (const code of ['ABORTED', 'APPROVAL_REJECTED', 'ZHAO_SCAR_BLOCKED']) {
      assert.equal(observeToolResult(state, e, { isError: true, error: { message: 'c', info: { name: 'X', code } }, value: foreground(1).value }).kind, 'ignored-control');
    }
    assert.equal(inspectScars(state, s).length, 0);
  }
  // A non-shell tool's exitCode-looking value is data, not a shell verdict.
  {
    const s = makeSession('non-shell');
    const { state } = clockState();
    const e = execOf(s, 'frobnicate', { target: 'x' });
    const odd = { isError: false, content: [], value: { kind: 'foreground', exitCode: 7, signal: null, timedOut: false, aborted: false } };
    assert.equal(observeToolResult(state, e, odd).kind, 'ignored');
    assert.equal(observeToolResult(state, e, odd).kind, 'ignored');
    assert.equal(inspectScars(state, s).length, 0);
    // Ordinary non-shell failure then success still works exactly as before.
    assert.equal(observeToolResult(state, e, toolFailure()).kind, 'recorded');
    assert.equal(observeToolResult(state, e, odd).kind, 'cleared');
    assert.equal(inspectScars(state, s).length, 0);
  }
});

test('observe mode records real shell failures without installing a block', () => {
  const s = makeSession();
  const { state } = clockState({ mode: 'observe' });
  const e = execOf(s, 'pwsh', pwsh('npm test'));
  assert.equal(observeToolResult(state, e, foreground(1)).kind, 'recorded');
  assert.equal(observeToolResult(state, e, foreground(1)).kind, 'recorded');
  const scar = inspectScars(state, s)[0];
  assert.equal(scar.strikes, 2);
  assert.equal(scar.blocked, false);
  assert.equal(checkBeforeTool(state, e), undefined);
  assert.equal(scarSenseSummary(state, s).entries[0].strikes, 2);
});

test('a successful write/edit/apply_patch invalidates pwsh/bash scars but keeps non-shell scars', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  const fam = execOf(s, 'pwsh', pwsh('npm test'));
  const exact = execOf(s, 'pwsh', { description: 'heredoc', command: 'cat <<EOF\nnpm test\nEOF' });
  const otherShell = execOf(s, 'bash', { description: 'build', command: 'make build' });
  const read = execOf(s, 'read', { file_path: 'C:\\probe\\missing.txt' });
  for (const e of [fam, fam, exact, exact, otherShell, otherShell, read, read]) observeToolResult(state, e, e === read ? toolFailure() : foreground(1));
  assert.equal(inspectScars(state, s).length, 4);
  assert.equal(checkBeforeTool(state, fam)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  assert.equal(checkBeforeTool(state, read)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  clock.now += 500;
  const write = execOf(s, 'write', { file_path: 'C:\\probe\\src\\fix.js', content: '// fix' });
  assert.deepEqual(observeToolResult(state, write, { isError: false, content: [], value: { ok: true } }), { kind: 'mutated', cleared: 3 });
  const left = inspectScars(state, s);
  assert.equal(left.length, 1);
  assert.equal(left[0].tool, 'read');
  assert.equal(checkBeforeTool(state, fam), undefined);
  assert.equal(checkBeforeTool(state, exact), undefined);
  assert.equal(checkBeforeTool(state, otherShell), undefined);
  assert.equal(checkBeforeTool(state, read)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  // edit and apply_patch are recognized too, returning the number cleared (0 here).
  assert.deepEqual(observeToolResult(state, execOf(s, 'edit', { file_path: 'a.js', old_string: 'a', new_string: 'b' }), { isError: false, content: [], value: { ok: true } }), { kind: 'mutated', cleared: 0 });
  assert.deepEqual(observeToolResult(state, execOf(s, 'apply_patch', { input: '*** Begin Patch\n*** End Patch' }), { isError: false, content: [] }), { kind: 'mutated', cleared: 0 });
  // Read-only or private-output calls are NOT workspace mutations: they must
  // not clear an armed shell scar (adversarial round 2: str_replace_editor view
  // and document_* write only to the Office kit's private output store).
  const guardState = clockState().state;
  const guard = execOf(s, 'bash', { description: 'guard', command: 'make verify' });
  observeToolResult(guardState, guard, foreground(1));
  observeToolResult(guardState, guard, foreground(1));
  const nonMutations = [
    ['str_replace_editor', { command: 'view', path: 'a.js' }],
    ['str_replace_editor', { path: 'a.js' }],
    ['str_replace_editor', { command: 'unknown-command', path: 'a.js' }],
    ['document_render', { operation: 'render', path: 'doc.docx' }],
    ['document_convert', { operation: 'convert', path: 'doc.docx', format: 'pdf' }],
    ['document_recalculate', { operation: 'recalculate', path: 'book.xlsx' }],
  ];
  for (const [name, args] of nonMutations) {
    assert.deepEqual(observeToolResult(guardState, execOf(s, name, args), { isError: false, content: [], value: { ok: true } }), { kind: 'ignored' }, `${name}:${args.command ?? ''}`);
    assert.equal(checkBeforeTool(guardState, guard)?.info?.code, 'ZHAO_SCAR_BLOCKED', `${name} must not clear an armed shell scar`);
  }
  // str_replace_editor's writing commands are real workspace mutations.
  for (const command of ['create', 'str_replace', 'insert']) {
    const g = execOf(s, 'bash', { description: `guard-${command}`, command: `make ${command}` });
    observeToolResult(state, g, foreground(1));
    observeToolResult(state, g, foreground(1));
    assert.deepEqual(observeToolResult(state, execOf(s, 'str_replace_editor', { command, path: 'a.js' }), { isError: false, content: [], value: { ok: true } }), { kind: 'mutated', cleared: 1 }, command);
    assert.equal(checkBeforeTool(state, g), undefined, command);
  }
  assert.equal(inspectScars(state, s).length, 1);
});

test('failed or missing mutating results do not invalidate shell scars', () => {
  const s = makeSession();
  const { state } = clockState();
  const shell = execOf(s, 'pwsh', pwsh('npm test'));
  observeToolResult(state, shell, foreground(1));
  observeToolResult(state, shell, foreground(1));
  for (const name of ['write', 'edit', 'apply_patch']) {
    const m = execOf(s, name, name === 'apply_patch' ? { input: 'bad' } : { file_path: 'a.js' });
    const outcome = observeToolResult(state, m, toolFailure('EACCES', 'denied'));
    assert.notEqual(outcome.kind, 'mutated', name);
    assert.equal(checkBeforeTool(state, shell)?.info?.code, 'ZHAO_SCAR_BLOCKED', name);
  }
  // Direct calls with no result object are not mutation evidence either.
  assert.equal(observeToolResult(state, execOf(s, 'write', { file_path: 'a' }), undefined).kind, 'ignored');
  const byName = inspectScars(state, s);
  assert.ok(byName.some((scar) => scar.tool === 'pwsh' && scar.errorCode === 'EXIT_1'));
});

test('oversized apply_patch still invalidates a shell scar even though it is never fingerprinted', () => {
  const s = makeSession();
  const { state } = clockState();
  const shell = execOf(s, 'pwsh', pwsh('npm test'));
  observeToolResult(state, shell, foreground(1));
  observeToolResult(state, shell, foreground(1));
  assert.equal(checkBeforeTool(state, shell)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  const huge = `*** Begin Patch\n${'+x'.repeat(20_000)}\n*** End Patch`;
  assert.ok(huge.length > 32 * 1024);
  const patch = execOf(s, 'apply_patch', { input: huge });
  assert.deepEqual(observeToolResult(state, patch, { isError: false, content: [] }), { kind: 'mutated', cleared: 1 });
  assert.equal(inspectScars(state, s).length, 0);
  assert.equal(checkBeforeTool(state, shell), undefined);
  // The huge patch itself remains unfingerprinted as before: failures are ignored.
  assert.equal(observeToolResult(state, patch, toolFailure()).kind, 'ignored');
  assert.equal(inspectScars(state, s).length, 0);
});

test('invalidation is session-scoped and a fix-edit-rerun loop is not blocked as a stale repeat', () => {
  const s1 = makeSession('edit-loop');
  const s2 = makeSession('other-session');
  const { state, clock } = clockState();
  const testCmd = execOf(s1, 'pwsh', pwsh('npm test'));
  const sameInOther = execOf(s2, 'pwsh', pwsh('npm test'));
  const edit = execOf(s1, 'edit', { file_path: 'C:\\probe\\src\\math.js', old_string: 'a', new_string: 'b' });
  const okEdit = { isError: false, content: [], value: { ok: true } };

  observeToolResult(state, sameInOther, foreground(1));
  observeToolResult(state, sameInOther, foreground(1));
  // Red: one failing run, then a real edit -> the old strike is stale.
  observeToolResult(state, testCmd, foreground(1));
  clock.now += 1_000;
  assert.equal(observeToolResult(state, edit, okEdit).cleared, 1);
  // Green attempt still failing: fresh strike 1, not blocked, not even armed.
  let out = observeToolResult(state, testCmd, foreground(1));
  assert.equal(out.kind, 'recorded');
  assert.equal(out.strikes, 1);
  assert.equal(checkBeforeTool(state, testCmd), undefined);
  // A second failing retry without an intervening change reaches the threshold.
  clock.now += 1_000;
  out = observeToolResult(state, testCmd, foreground(1));
  assert.equal(out.kind, 'armed');
  assert.equal(out.strikes, 2);
  assert.equal(checkBeforeTool(state, testCmd)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  // Another edit releases the brake: conditions changed again.
  clock.now += 1_000;
  assert.equal(observeToolResult(state, edit, okEdit).cleared, 1);
  assert.equal(checkBeforeTool(state, testCmd), undefined);
  assert.equal(inspectScars(state, s1).length, 0);
  // The other session's scar was never touched by s1's edit.
  const other = inspectScars(state, s2);
  assert.equal(other.length, 1);
  assert.equal(other[0].tool, 'pwsh');
  assert.equal(other[0].strikes, 2);
  assert.equal(checkBeforeTool(state, sameInOther)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  // Finally a real green exit 0 clears the fresh strike in s1.
  assert.equal(observeToolResult(state, testCmd, foreground(1)).kind, 'recorded');
  clock.now += 1_000;
  assert.equal(observeToolResult(state, testCmd, foreground(0)).kind, 'cleared');
  assert.equal(inspectScars(state, s1).length, 0);
});

test('stdout, stderr, command text and signal junk never leak through status, ENV or denial', () => {
  const s = makeSession();
  const { state } = clockState();
  const secretOut = 'TOKEN_STDOUT_SECRET_123';
  const secretErr = 'TOKEN_STDERR_SECRET_456';
  const secretCmd = 'secret-tool --password hunter2';
  const e = execOf(s, 'pwsh', pwsh(secretCmd));
  const result = foreground(1, { signal: null }, { stdout: secretOut, stderr: secretErr });
  result.content = [{ type: 'text', text: `${secretOut}\n${secretErr}\n[exit code: 1]` }];
  observeToolResult(state, e, result);
  observeToolResult(state, e, result);
  const status = executeScarTool(state, { op: 'status' }, execOf(s, 'zhao_scar', { op: 'status' }));
  const denied = checkBeforeTool(state, e);
  const map = executeScarTool(state, { op: 'map' }, execOf(s, 'zhao_scar', { op: 'map' }));
  const summary = scarSenseSummary(state, s);
  const haystacks = [JSON.stringify(status), status.text, JSON.stringify(inspectScars(state, s)), denied.reason, JSON.stringify(summary), map.text];
  for (const text of haystacks) {
    for (const secret of [secretOut, secretErr, secretCmd, 'hunter2']) assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  assert.equal(status.scars[0].errorCode, 'EXIT_1');
  assert.equal(status.scars[0].errorMessage, '');
  assert.match(status.text, /err=EXIT_1 strikes=2 blockedFor=\d+s/);
  // Signal text is sanitized into a bounded code token.
  const weird = shellOutcomeOf(foreground(null, { signal: 'SIG; rm -rf /\n' }));
  assert.equal(weird.kind, 'failure');
  assert.match(weird.code, /^SIGNAL_[A-Z0-9_+.-]{0,24}$/);
  assert.ok(!weird.code.includes(' '));
  assert.ok(!weird.code.includes('\n'));
});

test('a successful mutator clears its own exact scar too, so one later failure is not an instant block', () => {
  const cases = [
    ['write', { file_path: 'src/a.js', content: 'fixed' }, 'FS_STALE_VERSION', { path: 'src/a.js', bytes: 5 }],
    ['edit', { file_path: 'src/a.js', old_string: 'a', new_string: 'b' }, 'FS_STALE_VERSION', { path: 'src/a.js' }],
    ['apply_patch', { input: '*** Begin Patch\n*** End Patch' }, 'FS_PATCH_FAILED', { phase: 'commit', cancelled: false, operations: [{ status: 'completed' }] }],
  ];
  for (const [name, args, failCode, successValue] of cases) {
    const s = makeSession(`own-${name}`);
    const { state, clock } = clockState();
    const e = execOf(s, name, args);
    assert.equal(observeToolResult(state, e, toolFailure(failCode, 'stale version')).kind, 'recorded', name);
    assert.equal(observeToolResult(state, e, toolFailure(failCode, 'stale version')).kind, 'armed', name);
    assert.equal(checkBeforeTool(state, e)?.info?.code, 'ZHAO_SCAR_BLOCKED', name);
    // Cooldown expires; the very same call now succeeds.
    clock.now += 61_000;
    assert.equal(checkBeforeTool(state, e), undefined, name);
    assert.deepEqual(observeToolResult(state, e, { isError: false, content: [], value: successValue }), { kind: 'mutated', cleared: 1 }, name);
    assert.equal(inspectScars(state, s).length, 0, name);
    assert.equal(scarSenseSummary(state, s), undefined, name);
    // One new transient failure starts from one strike, not from the stale two.
    clock.now += 1_000;
    assert.equal(observeToolResult(state, e, toolFailure(failCode, 'new transient')).kind, 'recorded', name);
    assert.equal(inspectScars(state, s)[0].strikes, 1, name);
    assert.equal(checkBeforeTool(state, e), undefined, `${name}: one later failure must not immediately block`);
  }
});

test('cancelled or ineffective mutation commits are not changes; a partial commit with a completed operation is', () => {
  const s = makeSession();
  const { state } = clockState();
  const shell = execOf(s, 'pwsh', pwsh('npm test'));
  observeToolResult(state, shell, foreground(1));
  observeToolResult(state, shell, foreground(1));
  assert.equal(checkBeforeTool(state, shell)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  const patch = (input, value) => observeToolResult(state, execOf(s, 'apply_patch', { input }), { isError: false, content: [], value });
  // Cancelled save with nothing completed: no invalidation.
  assert.equal(patch('cancelled', { phase: 'commit', cancelled: true, affectedPaths: [], operations: [{ status: 'skipped' }] }).kind, 'ignored');
  assert.equal(checkBeforeTool(state, shell)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  // A commit listing only failed/unknown operations: no completed change.
  assert.equal(patch('ineffective', { phase: 'commit', cancelled: false, operations: [{ status: 'failed' }, { status: 'unknown' }] }).kind, 'ignored');
  assert.equal(checkBeforeTool(state, shell)?.info?.code, 'ZHAO_SCAR_BLOCKED');
  // A partial commit where at least one operation completed did change the workspace.
  assert.deepEqual(patch('partial', { phase: 'commit', cancelled: false, operations: [{ status: 'completed' }, { status: 'failed' }] }), { kind: 'mutated', cleared: 1 });
  assert.equal(inspectScars(state, s).length, 0);
  assert.equal(checkBeforeTool(state, shell), undefined);
  // Hostile isError getter: observation is fail-open and never throws.
  const hostile = { get isError() { throw new Error('boom'); } };
  assert.deepEqual(observeToolResult(state, execOf(s, 'write', { file_path: 'x' }), hostile), { kind: 'ignored-error' });
});
