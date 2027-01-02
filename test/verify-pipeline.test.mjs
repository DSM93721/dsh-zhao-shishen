import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFinishCheckMessage,
  buildWorkContext,
  createWorkState,
  extractStructuredVerifyCommand,
  extractVerifyCommand,
  observeToolResult,
} from '../lib/work-state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-pipeline-'));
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
  return { id: 'session-1', header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header } };
}

function makeExec(session, tool, args, extra = {}) {
  return { name: tool, arguments: args, agent: { id: session.id, session }, ...extra };
}

function shellResult(exitCode, extra = {}) {
  return { isError: false, content: [], value: { kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: '/tmp', ...extra } };
}

function setup(t) {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let now = 1000;
  const state = createWorkState({}, { now: () => (now += 1), syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const finish = () => buildFinishCheckMessage(work(), state.config);
  const write = (rel, content) => {
    writeFile(dir, rel, content);
    return observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), { isError: false, content: [], value: { ok: true } });
  };
  const run = (command, exitCode, extra = {}, tool = 'pwsh', argsExtra = {}) => observeToolResult(
    state, makeExec(session, tool, { command, ...argsExtra }), shellResult(exitCode, extra),
  );
  return { dir, session, state, work, text, finish, write, run };
}

const pwsh = (command) => ({ name: 'pwsh', arguments: { command } });
const bash = (command) => ({ name: 'bash', arguments: { command } });

test('0.18.0 pipeline genes: the literal recogniser is unchanged and the structured recogniser is additive', () => {
  const forms = [
    'npm test 2>&1 | Select-Object -Last 25 | Out-String -Width 260',
    'node --test test/a.test.mjs 2>&1 | Select-Object -Last 30',
    "cd work\\pkg; $env:NO_COLOR='1'; npm test 2>&1 | Select-String -Pattern '^✖|^ℹ (tests|pass|fail)' -Context 0,4 | Select-Object -Last 140 | Out-String -Width 260",
    'npm run lint 2>&1 | Out-String',
    'npx tsc --noEmit 2>&1 | Where-Object { $_ }',
    'node --test test/a.test.mjs 2>&1 | ForEach-Object { $_.Line.Trim() }',
    'node --version; npm test 2>&1 | Select-Object -Last 9 # tail only',
  ];
  for (const command of forms) {
    assert.equal(extractVerifyCommand(pwsh(command)), undefined, `legacy stays literal: ${command}`);
    assert.ok(extractStructuredVerifyCommand(pwsh(command)), `structured recognises: ${command}`);
  }
  assert.equal(extractStructuredVerifyCommand(pwsh(forms[0])), 'test');
  assert.equal(extractStructuredVerifyCommand(pwsh(forms[3])), 'lint');
  assert.equal(extractStructuredVerifyCommand(pwsh(forms[4])), 'typecheck');
  // Legacy literal forms are still recognised by both.
  for (const command of ['npm test', 'node --test test/a.test.mjs', 'tsc --noEmit']) {
    assert.equal(extractStructuredVerifyCommand(pwsh(command)), extractVerifyCommand(pwsh(command)));
  }
  // Background calls and bash pipelines are never classified by the new layer.
  assert.equal(extractStructuredVerifyCommand({ name: 'pwsh', arguments: { command: forms[0], run_in_background: true } }), undefined);
  assert.equal(extractStructuredVerifyCommand(bash(forms[0])), undefined);
  assert.equal(extractVerifyCommand(bash(forms[0])), undefined);
});

test('0.18.0 pipeline genes: early-terminating, trailing-statement and data forms stay unrecognised', () => {
  const rejected = [
    // Early termination can turn a failing runner into exit 0 (live-probed).
    'npm test 2>&1 | Select-Object -First 12',
    'npm test 2>&1 | Select-Object -First 12 | Out-String',
    'npm test 2>&1 | Select-Object -First 12 -Skip 1',
    'npm test 2>&1 | Select-Object -Index 0',
    'npm test 2>&1 | Select-Object -Last 0',
    'npm test 2>&1 | Select-Object -Last 3 -First 1',
    'npm test 2>&1 | Select-Object -Property Length',
    "npm test 2>&1 | Select-String -Pattern 'fail' -Quiet",
    "npm test 2>&1 | Select-String -Pattern 'fail' -List",
    'npm test 2>&1 | Select-String -Pattern "$(Get-Date)"',
    "npm test 2>&1 | Select-String -Pattern (Get-Date)",
    'npm test 2>&1 | Select-String -Pattern `x`',
    "npm test 2>&1 | Select-String -Pattern 'unterminated",
    'npm test 2>&1 | Select-String -Path x',
    // Arbitrary script blocks are not a consuming filter.
    'npm test 2>&1 | ForEach-Object { break }',
    'npm test 2>&1 | ForEach-Object { $_; node evil.mjs }',
    "npm test 2>&1 | ForEach-Object { $_.Trim('x') }",
    "npm test 2>&1 | Where-Object { $_ -ne 'x' }",
    'npm test 2>&1 | ForEach-Object -Parallel { $_ }',
    // Not in the closed set (may be native or early-stopping).
    'npm test 2>&1 | Tee-Object log.txt',
    'npm test 2>&1 | Out-File log.txt',
    'npm test 2>&1 | tail -20',
    'npm test 2>&1 | Select-Object -Last 10 | findstr foo',
    // Trailing statements or assignments make the shell exit 0 on failure.
    "npm test 2>&1 | Select-Object -Last 20; 'exit=' + $LASTEXITCODE",
    'npm test 2>&1 | Select-Object -Last 20; "exit=$LASTEXITCODE"',
    '$out = npm test 2>&1 | Select-Object -Last 20; $out.Length',
    '$out = npm test 2>&1 | Out-String; $lines = $out -split "`n"; $lines',
    'npm test 2>&1 | Select-Object -Last 20; echo done',
    'npm test 2>&1 | Out-String && echo hi',
    // Conditional / background prefixes may skip the runner yet exit non-zero.
    'cd work\\pkg && npm test 2>&1 | Select-Object -Last 10',
    'cd work\\pkg || npm test 2>&1 | Select-Object -Last 10',
    'Write-Output start & npm test 2>&1 | Select-Object -Last 10',
    // Malformed / incomplete pipelines.
    'npm test 2>&1 | | Select-Object -Last 10',
    'npm test 2>&1 | Select-Object -Last 10 |',
    '| Select-Object -Last 10',
    // Informational / skipped runners do not become evidence through a pipe.
    'npm test --watch 2>&1 | Select-Object -Last 10',
    'pytest --collect-only 2>&1 | Select-Object -Last 10',
    'cargo test --no-run 2>&1 | Select-Object -Last 10',
    'node script.mjs 2>&1 | Select-Object -Last 10',
    'Get-ChildItem | Select-Object -Last 10',
    'npm test || echo ok',
    'npm test &',
    // Prefix/subexpression cases: legacy prefixes and runner-argument subexpressions.
    'exit 0; node --test fail.test.mjs',
    'exit 0 && node --test fail.test.mjs',
    'exit 0 || npm test',
    'if ($true) { exit 0 }; node --test fail.test.mjs',
    'throw "boom"; node --test pass.test.mjs',
    'node --test fail.test.mjs "$(exit 0)"',
    'node --test fail.test.mjs 2>&1 "$(exit 0)" | Out-String',
    'npm test "$(exit 0)"',
    'node --test fail.test.mjs $(exit 0)',
    'node --test fail.test.mjs @(exit 0)',
    'node --test fail.test.mjs (exit 0)',
    'node --test fail.test.mjs "$(Write-Output x; exit 0)"',
    'Write-Output "$(exit 0)"; node --test fail.test.mjs',
    // Brace-expression cases: brace-based expressions execute in runner argument position.
    'node --test fail.test.mjs @{x=. {exit 0}}',
    'node --test fail.test.mjs @{x={exit 0}.Invoke()}',
    'node --test fail.test.mjs @{x={exit 0}.InvokeReturnAsIs()}',
    'node --test fail.test.mjs 2>&1 @{x={exit 0}.Invoke()} | Out-String',
    "node --test pass.test.mjs @{x={throw 'boom'}.Invoke()}",
    'node --test pass.test.mjs @{x={exit 0}.Invoke()}',
    "node --test pass.test.mjs @{x={throw 'boom'}.Invoke()} | Out-String",
  ];
  for (const command of rejected) {
    assert.equal(extractStructuredVerifyCommand(pwsh(command)), undefined, `must stay unknown: ${command}`);
  }
  // R1/R2 also had to be closed in the literal (legacy) entry point, because
  // extractStructuredVerifyCommand consults it first.
  for (const command of [
    'exit 0; node --test fail.test.mjs',
    'exit 0 && node --test fail.test.mjs',
    'if ($true) { exit 0 }; node --test fail.test.mjs',
    'throw "boom"; node --test pass.test.mjs',
    'node --test fail.test.mjs "$(exit 0)"',
    'node --test fail.test.mjs $(exit 0)',
    'node --test fail.test.mjs @(exit 0)',
    'node --test fail.test.mjs "$(Write-Output x; exit 0)"',
    'node --test fail.test.mjs @{x=. {exit 0}}',
    'node --test fail.test.mjs @{x={exit 0}.Invoke()}',
    'node --test fail.test.mjs @{x={exit 0}.InvokeReturnAsIs()}',
    "node --test pass.test.mjs @{x={throw 'boom'}.Invoke()}",
  ]) {
    assert.equal(extractVerifyCommand(pwsh(command)), undefined, `legacy must reject: ${command}`);
  }
  // A single-quoted $(...) is literal text, not an executed subexpression.
  assert.equal(extractStructuredVerifyCommand(pwsh("node --test fail.test.mjs '$(exit 0)'")), 'test');
});

test('0.18.0 pipeline genes: runner resolution requires a sole runner at the start of the trailing pipeline', () => {
  // Multiple runners in one pipeline are ambiguous: real pwsh 7.7.1 exits
  // non-zero when any native in the pipeline fails, so a non-zero exit here
  // cannot be attributed to the last runner (adversarial F3). Stay unknown.
  assert.equal(extractStructuredVerifyCommand(pwsh('npm test 2>&1 | Select-Object -Last 20 | npm run build 2>&1 | Out-String')), undefined);
  assert.equal(extractStructuredVerifyCommand(pwsh('npm run build 2>&1 | Select-String -Pattern ok | npm test 2>&1 | Select-Object -Last 5')), undefined);
  // A stage before the runner can fail independently of the runner, so the
  // runner must also be the first stage of this trailing pipeline.
  assert.equal(extractStructuredVerifyCommand(pwsh('Out-String | npm test 2>&1 | Select-Object -Last 5')), undefined);
  // A recognised runner as the final segment is already the legacy literal
  // case; that old rule is unchanged and does not go through the new layer.
  assert.equal(extractStructuredVerifyCommand(pwsh('npm test 2>&1 | Select-Object -Last 20 | npm run build 2>&1')), 'build');
  // A sole runner after safe literal prefixes is accepted.
  assert.equal(extractStructuredVerifyCommand(pwsh("Set-Location 'work\\pkg'; $env:NO_COLOR='1'; node --test test/a.test.mjs 2>&1 | Select-String -Pattern 'ok' -Context 0,2 | Out-String")), 'test');
  // Here-strings / multi-line data are opaque, as in the literal recogniser.
  assert.equal(extractStructuredVerifyCommand(pwsh("@'\nnpm test 2>&1 | Select-Object -Last 5\n'@ | Out-String")), undefined);
  // Line breaks and double-quoted data inside the command are preserved.
  assert.equal(extractStructuredVerifyCommand(pwsh('npm test 2>&1 | Out-String\r\n')), 'test');
  assert.equal(extractStructuredVerifyCommand(pwsh('npm test 2>&1 | Select-String -Pattern "a|b"')), 'test');
});

test('0.18.0 pipeline genes: a piped pass becomes recognised evidence only with a structured exit code', (t) => {
  const { session, state, work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  assert.match(text(), /^\[WORK\] wrote=1 verify=unknown lint=ok files=1 /);
  const piped = 'npm test 2>&1 | Select-Object -Last 25 | Out-String -Width 260';
  const observed = run(piped, 0);
  assert.equal(observed.kind, 'verify');
  assert.equal(observed.status, 'pass');
  assert.equal(work().verify.result, 'pass');
  assert.equal(work().verify.label, 'test');
  assert.equal(work().verify.runner, 'npm');
  assert.match(text(), /^\[WORK\] wrote=1 verify=pass\(test\) lint=ok files=1 /);
  assert.equal(finish(), '');

  // Text-only / legacy result shapes carry no structured exit code: ignored.
  const s2 = makeSession({ cwd: '/tmp' });
  const bare = createWorkState({}, { now: () => 2000, syntaxCheck: () => ({ ok: true }) });
  const exec = makeExec(s2, 'pwsh', { command: piped });
  observeToolResult(bare, exec, { isError: false, content: [{ type: 'text', text: 'all good' }] });
  assert.equal(bare.sessions.get('session-1').verify, null);
  observeToolResult(bare, exec, { isError: false, content: [], value: { ok: true } });
  assert.equal(bare.sessions.get('session-1').verify, null);
});

test('0.18.0 pipeline genes: piped failure is recorded, same invocation pass clears it, different invocation does not', (t) => {
  const { work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const piped = "node --test test/a.test.mjs 2>&1 | Select-String -Pattern '^✖|^ℹ (tests|pass|fail)' -Context 0,4 | Select-Object -Last 140 | Out-String -Width 260";
  const failed = run(piped, 1, { stderr: { text: '1 test failed' } });
  assert.equal(failed.kind, 'verify');
  assert.equal(failed.status, 'fail');
  assert.equal(work().verify.result, 'fail');
  assert.equal(work().verify.label, 'test');
  assert.equal(work().verify.runner, 'node');
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(node\) exit=1/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);
  const failedScope = work().verify.scope;

  // Same piped invocation passes: clears the unresolved failure.
  assert.equal(run(piped, 0).status, 'pass');
  assert.equal(work().verify.result, 'pass');
  assert.equal(work().verifyFails.size, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(work().verify.scope, failedScope);

  // A different filter is a different scope: its pass is not proof for the failed one.
  assert.equal(run(piped, 1).status, 'fail');
  assert.equal(work().verifyFails.size, 1);
  const other = 'node --test test/a.test.mjs 2>&1 | Select-Object -Last 14';
  assert.equal(run(other, 0).status, 'pass');
  assert.equal(work().verifyFails.size, 1, 'unresolved node failure stays until the same invocation passes');
  assert.match(text(), /verify=fail\(test\)/);
  assert.equal(run(piped, 0).status, 'pass');
  assert.equal(work().verifyFails.size, 0);
});

test('0.18.0 pipeline genes: piped pass goes stale after an observed code change', (t) => {
  const { work, text, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  assert.equal(run('npm test 2>&1 | Select-Object -Last 14', 0).status, 'pass');
  assert.match(text(), /verify=pass\(test\)/);
  // A subsequent observed code write makes the earlier piped pass stale, just
  // like a literal final-segment verification pass.
  write('src/app.js', 'export const value = 2;\n');
  assert.equal(work().verify.result, 'pass', 'field-level record still says pass');
  assert.match(text(), /verify=stale\(test\)/);
});

test('0.18.0 pipeline genes: a masked -First pipe with exit 0 never records a pass', (t) => {
  const { work, text, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const before = text();
  // Even though the host reports exit 0, the form is not recognised: unknown, no evidence.
  const observed = run('npm test 2>&1 | Select-Object -First 12', 0);
  assert.notEqual(observed?.kind, 'verify');
  assert.equal(work().verify, null);
  assert.match(text(), /verify=unknown/);
  assert.equal(text(), before);
  // Same for the trailing-echo and assignment shapes.
  run('npm test 2>&1 | Select-Object -Last 20; "exit=$LASTEXITCODE"', 0);
  run('$out = npm test 2>&1 | Out-String; $out.Length', 0);
  assert.equal(work().verify, null);
  // A bash pipeline is not recognised even with a structured zero exit.
  run('npm test 2>&1 | Select-Object -Last 20', 0, {}, 'bash');
  assert.equal(work().verify, null);
});

test('0.18.0 pipeline genes: timeouts behind a consuming filter count as failed verification', (t) => {
  const { work, text, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const observed = run('npm test 2>&1 | Select-Object -Last 20', null, { timedOut: true });
  assert.equal(observed.kind, 'verify');
  assert.equal(observed.status, 'fail');
  assert.equal(work().verify.result, 'fail');
  assert.equal(work().verify.timedOut, true);
  assert.match(text(), /verify=fail\(test\)/);
});

test('0.18.0 pipeline genes: block comments, unsafe prefixes and non-closed parameter forms stay unrecognised', () => {
  const rejected = [
    // Adversarial F1: a PowerShell block comment can hide quotes so that the real
    // pipeline is `-First 1 | Out-String` (exit 0) while a naive splitter sees
    // a whitelisted tail. Both the new layer and the inherited literal layer
    // must stay unknown.
    "node --test fail.test.mjs 2>&1 <# ' #> | Select-Object -First 1 <# '#> | Out-String",
    "npm test 2>&1 <# don't truncate #> | Select-Object -First 1",
    'npm test 2>&1 <# unterminated block comment | Out-String',
    // Adversarial review H4: PowerShell treats smart quotes (U+2018..U+201F)
    // as quotes; `#` inside one can hide a real `-First`/`exit 0` from the
    // ASCII-only scanner. Any smart quote makes the command unknown.
    'node --test fail.test.mjs 2>&1 \u201Ca # b\u201D | Select-Object -First 1 | Out-String',
    'node --test fail.test.mjs 2>&1 \u2018a # b\u2019 | Select-Object -First 1 | Out-String',
    'npm test \u201Ca # b\u201D | Select-Object -First 1',
    'Set-Location \u2018x # y\u2019 ; exit 0\nnode --test test/a.test.mjs 2>&1 | Out-String',
    '$env:RT0180_MSG=\'don\u2019t\'; npm test 2>&1 | Out-String',
    "Set-Location 'O\u2019Brien'; npm test 2>&1 | Out-String",
    "npm test 2>&1 | Select-String -Pattern 'don\u2019t'",
    // Adversarial review E01–E07: a bare env RHS is a command expression, not
    // a literal: `$env:X=exit` exits the shell with 0 before the runner runs.
    '$env:RT0180=exit; npm test 2>&1 | Out-String',
    '$env:RT0180=exit\nnpm test 2>&1 | Out-String',
    '$env:RT0180=whoami; npm test 2>&1 | Out-String',
    '$env:RT0180=abc; npm test 2>&1 | Out-String',
    // Adversarial F4: a prefix can abort the shell before the runner runs.
    'exit 0; node --test test/a.test.mjs 2>&1 | Out-String',
    'if ($true) { exit 0 }; node --test test/a.test.mjs 2>&1 | Out-String',
    'throw "boom"; npm test 2>&1 | Out-String',
    'return; npm test 2>&1 | Out-String',
    "Invoke-Expression 'exit 0'; npm test 2>&1 | Out-String",
    'function Out-String {}; npm test 2>&1 | Out-String',
    '$env:NO_COLOR=$(exit 0); npm test 2>&1 | Out-String',
    "Set-Location C:\\definitely-not-exist -ErrorAction Stop; npm test 2>&1 | Out-String",
    'git status --short; npm test 2>&1 | Select-Object -Last 5',
    // Adversarial F2: parameter-set traps and out-of-range integers that made a
    // passing runner exit 1 and created sticky false-fail debt.
    'npm test 2>&1 | Out-String -Stream -NoNewline',
    'npm test 2>&1 | Out-String -Width 80 -Stream -NoNewline',
    'npm test 2>&1 | Out-String -NoNewline -Width 20 -Stream',
    'npm test 2>&1 | Out-String -Width 1',
    'npm test 2>&1 | Out-String -Width 2147483648',
    'npm test 2>&1 | Out-String -Width 80 -Width 90',
    'npm test 2>&1 | Out-String -NoNewline -NoNewline',
    'npm test 2>&1 | Out-String -Stream -Stream',
    'npm test 2>&1 | Select-Object -Last 2147483648',
    'npm test 2>&1 | Select-Object -Last 99999999999999999999',
    // Adversarial F5 + F2: abbreviations and parameters outside the closed
    // Select-String grammar are rejected, including -Quiet:0 and -Li.
    "npm test 2>&1 | Select-String -Pattern 'ok' -Quie",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Quiet:0",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Lis",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Li",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Raw -Quie",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Path sample.txt",
    "npm test 2>&1 | Select-String -Pattern 'ok' -InputObject 'ok'",
    "npm test 2>&1 | Select-String -Pattern 'ok' -SimpleMatch",
    "npm test 2>&1 | Select-String -Pattern 'ok' -CaseSensitive",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Context 0",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Context 0,1,2",
    // Adversarial review B06/B07: Int32-sized Context passes parameter binding
    // but throws "Array dimensions exceeded supported range" at runtime.
    "npm test 2>&1 | Select-String -Pattern 'ok' -Context 0,2147483647",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Context 2147483647,0",
    "npm test 2>&1 | Select-String -Pattern 'ok' -Context 0,1001",
    "npm test 2>&1 | Select-String -Pattern ''",
    'npm test 2>&1 | Select-String -Pattern ok',
    'npm test 2>&1 | Select-String -Pattern "ok" -Encoding utf8',
    'npm test 2>&1 | Select-String -Pattern "ok" -Culture en-US',
  ];
  for (const command of rejected) {
    assert.equal(extractStructuredVerifyCommand(pwsh(command)), undefined, `must stay unknown: ${command}`);
  }
  assert.equal(extractVerifyCommand(pwsh("npm test 2>&1 <# don't truncate #> | Select-Object -First 1")), undefined, 'legacy must not credit a block-comment disguise');
  assert.equal(extractVerifyCommand(pwsh('node --test fail.test.mjs 2>&1 \u201Ca # b\u201D | Select-Object -First 1 | Out-String')), undefined, 'legacy must not credit a smart-quote disguise');
  assert.equal(extractVerifyCommand(pwsh('npm test \u201Ca # b\u201D | Select-Object -First 1')), undefined, 'legacy must not credit an npm smart-quote disguise');
});

test('0.18.0 pipeline genes: verified-safe parameter combinations and literal prefixes still pass classification', () => {
  const accepted = [
    ["Set-Location 'work\\pkg'; $env:NO_COLOR='1'; npm test 2>&1 | Select-Object -Last 25 | Out-String -Width 260", 'test'],
    ['cd work\\pkg; node --version; node --test test/a.test.mjs 2>&1 | Out-String -Stream -Width 80', 'test'],
    ["Push-Location 'release dir'; npm run lint 2>&1 | Where-Object { $_ }", 'lint'],
    ['npm test 2>&1 | Out-String -Width 80', 'test'],
    ['npm test 2>&1 | Out-String -Stream', 'test'],
    ['npm test 2>&1 | Out-String -NoNewline', 'test'],
    ['npm test 2>&1 | Out-String -NoNewline -Width 80', 'test'],
    ['npm test 2>&1 | Select-Object -Last 2147483647', 'test'],
    ["npm test 2>&1 | Select-String -Pattern '^✖|^ℹ (tests|pass|fail)' -Context 0,4 | Select-Object -Last 140 | Out-String -Width 260", 'test'],
    ['npm test 2>&1 | Select-String -Context 0,2 -Pattern "a|b"', 'test'],
    ['npm test 2>&1 | ForEach-Object { $_.Line.Trim() }', 'test'],
    ['$env:RT0180=123; npm test 2>&1 | Out-String', 'test'],
    ["$env:RT0180='exit'; npm test 2>&1 | Out-String", 'test'],
    ["npm test 2>&1 | Select-String -Pattern 'ok' -Context 0,1000", 'test'],
  ];
  for (const [command, label] of accepted) {
    assert.equal(extractStructuredVerifyCommand(pwsh(command)), label, `should be recognised: ${command}`);
  }
});

test('0.18.0 pipeline genes: an ambiguous multi-runner failure is never booked as fail(build)', (t) => {
  const { work, text, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  // `npm test` fails, `npm run build` passes, but pwsh exits non-zero because
  // any native failure makes the pipeline fail. Do not blame build.
  const observed = run('npm test 2>&1 | Out-String | npm run build 2>&1 | Out-String', 1, { stdout: { text: 'build ok' } });
  assert.notEqual(observed?.kind, 'verify');
  assert.equal(work().verify, null);
  assert.equal(work().verifyFails?.size || 0, 0);
  assert.match(text(), /verify=unknown/);
});
