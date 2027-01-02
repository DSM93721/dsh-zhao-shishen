import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  inspectScars,
  observeToolResult,
  scarSenseSummary,
  shellMutationOf,
} from '../lib/immune.js';

function makeSession(id = 'shell-mutation-session', header = {}) {
  return { id, header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header } };
}
function execOf(session, name, args) {
  return { name, arguments: args, agent: { id: session.id, session } };
}
// Real DSH pwsh/bash foreground envelope: the tool call itself is not an error
// even when exitCode is non-zero.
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
const pwsh = (command, extra = {}) => ({ description: 'Run command', command, ...extra });
const bash = (command, extra = {}) => ({ command, ...extra });

// Arm one shell family with two real-shaped failures; returns the third variant
// that the brake should deny while the scar is fresh.
function armShell(state, session, tool, command, thirdCommand = `${command} `) {
  const args = tool === 'pwsh' ? pwsh : bash;
  observeToolResult(state, execOf(session, tool, args(command, { description: 'first' })), foreground(1));
  const armed = observeToolResult(state, execOf(session, tool, args(command, { description: 'second' })), foreground(1));
  // enforce → armed; observe mode records strikes=2 without ever blocking.
  assert.ok(armed.kind === 'armed' || armed.kind === 'recorded', `unexpected second outcome ${armed.kind}`);
  assert.equal(armed.strikes, 2);
  return execOf(session, tool, args(thirdCommand, { description: 'third' }));
}

test('shellMutationOf recognizes only leading vocabulary words and subcommand mutators', () => {
  const positives = [
    ['pwsh', 'Set-Content -Path out.txt -Value x', 'file-command'],
    ['pwsh', '  out-file  -FilePath log.txt', 'file-command'],
    ['pwsh', 'SET-CONTENT src/a.js -Value x', 'file-command'],
    ['pwsh', 'Remove-Item -Recurse -Force dist', 'file-command'],
    ['pwsh', 'rm -rf dist', 'file-command'],
    ['pwsh', 'tee out.txt', 'file-command'],
    ['pwsh', 'Export-Csv -Path out.csv -NoTypeInformation', 'file-command'],
    ['pwsh', 'Expand-Archive -Path a.zip -DestinationPath out', 'file-command'],
    ['bash', 'cp -r a b', 'file-command'],
    ['bash', 'mkdir -p build && echo ok', 'file-command'],
    ['bash', 'chmod +x run.sh', 'file-command'],
    ['bash', 'tar -xzf a.tgz', 'file-command'],
    ['bash', 'touch marker.txt', 'file-command'],
    ['pwsh', 'git checkout main', 'git-worktree'],
    ['pwsh', 'git --no-pager restore .', 'git-worktree'],
    ['bash', 'git cherry-pick abc123', 'git-worktree'],
    ['bash', 'git stash', 'git-worktree'],
    ['pwsh', 'git apply fix.patch', 'git-worktree'],
    ['pwsh', 'npm install', 'package-install'],
    ['pwsh', 'npm i', 'package-install'],
    ['pwsh', 'npm --silent install', 'package-install'],
    ['bash', 'pnpm add -D vitest', 'package-install'],
    ['bash', 'yarn add react', 'package-install'],
    ['bash', 'pip install requests', 'package-install'],
    ['bash', 'pip3 uninstall oldpkg', 'package-install'],
    ['bash', 'pipx upgrade-all', 'package-install'],
    ['bash', 'poetry add httpx', 'package-install'],
    ['bash', 'cargo add serde', 'package-install'],
    ['bash', 'cargo install ripgrep', 'package-install'],
    ['bash', 'cargo clean', 'package-install'],
    ['bash', 'cargo vendor vendor-dir', 'package-install'],
    ['bash', 'dotnet restore', 'package-install'],
    ['bash', 'dotnet clean', 'package-install'],
    ['bash', 'apt-get purge -y oldpkg', 'package-install'],
    ['bash', 'apk del oldpkg', 'package-install'],
    ['bash', 'apt-get install -y curl', 'package-install'],
    ['bash', 'brew install jq', 'package-install'],
    ['bash', 'apt-get update', 'package-install'],
    ['bash', 'ln -s target link', 'file-command'],
    ['pwsh', 'robocopy src dst /E', 'file-command'],
    ['pwsh', 'md build', 'file-command'],
    ['pwsh', 'ren old.txt new.txt', 'file-command'],
    ['pwsh', 'git checkout -b feature', 'git-worktree'],
    ['pwsh', 'git clean -fd', 'git-worktree'],
    ['pwsh', 'tar -xzf a.tgz', 'file-command'],
    ['pwsh', 'tar -C out -xf a.tar', 'file-command'],
    ['pwsh', 'unzip -o a.zip', 'file-command'],
    ['pwsh', 'rsync -av src/ dst/', 'file-command'],
    ['pwsh', 'chmod -R 755 scripts', 'file-command'],
  ];
  for (const [tool, command, expected] of positives) {
    const args = tool === 'pwsh' ? pwsh(command) : bash(command);
    assert.equal(shellMutationOf(execOf(makeSession(), tool, args)), expected, `${tool}: ${command}`);
  }

  const negatives = [
    ['pwsh', ''], ['pwsh', '   \t \n  '], ['pwsh', 'Get-Content a.txt'],
    ['pwsh', 'Get-ChildItem'], ['pwsh', 'npm test'], ['pwsh', 'npm run build'],
    ['bash', 'npx prisma generate'], ['pwsh', 'git status'], ['pwsh', 'git diff --stat'],
    ['bash', 'git log --oneline'], ['bash', 'git add .'], ['bash', 'git fetch origin'],
    ['pwsh', 'git commit -m "Set-Content out.txt"'], ['pwsh', 'cargo build'], ['bash', 'cargo test'],
    ['bash', 'apt list --installed'], ['pwsh', 'echo Set-Content out.txt'],
    ['pwsh', 'Write-Output "rm -rf /"'], ['pwsh', "'Set-Content' -Path a -Value b"],
    ['pwsh', '& Set-Content -Path a -Value b'], ['pwsh', '$x = 1; Set-Content a b'],
    ['pwsh', 'cd build; rm -rf x'], ['pwsh', 'Get-Content a; Set-Content b c'],
    ['pwsh', 'if (Test-Path a) { Remove-Item a }'], ['bash', 'sudo rm -rf x'],
    ['bash', 'FOO=1 npm install'], ['bash', "python -c \"open('a','w').write('x')\""],
    ['bash', 'node scripts/gen.js'], ['bash', "sed -i 's/a/b/' f.txt"],
    ['bash', 'echo hi > out.txt'], ['bash', 'curl -o out.bin https://example.invalid'],
    ['bash', 'cat a > b'], ['pwsh', 'sc query wuauserv'], ['bash', 'xrm -rf x'],
    ['bash', '/bin/rm -rf x'], ['pwsh', '.\\npm.cmd install'],
    ['pwsh', 'Microsoft.PowerShell.Management\\Set-Content a b'], ['pwsh', '# Set-Content a b'],
    ['pwsh', '(Set-Content a b)'], ['bash', 'SET-CONTENT a b'],
    // Formatters are deliberately not in the vocabulary (they need argument-level
    // reading to tell write mode from check mode).
    ['bash', 'cargo fmt'], ['bash', 'cargo fmt --check'], ['pwsh', 'dotnet format'],
    ['pwsh', 'dotnet format --verify-no-changes'], ['bash', 'gofmt -w main.go'],
    ['bash', 'black .'], ['bash', 'prettier --write .'], ['bash', 'eslint --fix .'],
    // Read-only intent markers veto an otherwise recognized mutation.
    ['pwsh', 'git stash list'], ['pwsh', 'git stash show'], ['pwsh', 'git clean -n'],
    ['pwsh', 'git clean -nd'], ['pwsh', 'git clean -fdn'], ['pwsh', 'git apply --check fix.patch'],
    ['pwsh', 'git apply --stat fix.patch'], ['pwsh', 'git pull --dry-run'],
    ['pwsh', 'npm install --dry-run'], ['pwsh', 'npm ci --dry-run'], ['pwsh', 'npm install --help'],
    ['pwsh', 'pip install --dry-run'], ['pwsh', 'apt-get install -s pkg'],
    ['pwsh', 'apt-get install --simulate pkg'], ['pwsh', 'cargo install --list'],
    ['pwsh', 'tar -tf a.tar'], ['pwsh', 'tar -tzf a.tgz'], ['pwsh', 'unzip -l a.zip'],
    ['pwsh', 'unzip -t a.zip'], ['pwsh', 'zip -sf a.zip'], ['bash', 'rsync -n src/ dst/'],
    ['bash', 'rsync -avn src/ dst/'], ['bash', 'patch --dry-run < p.diff'], ['bash', 'dd --version'],
    ['bash', 'ln --version'], ['bash', 'rm --version'], ['pwsh', 'Tee-Object -Variable x'],
    ['pwsh', 'git --help checkout'],
  ];
  for (const [tool, command] of negatives) {
    const args = tool === 'pwsh' ? pwsh(command) : bash(command);
    assert.equal(shellMutationOf(execOf(makeSession(), tool, args)), undefined, `${tool}: ${command}`);
  }

  // Non-shell tools are never inspected, whatever their arguments look like.
  for (const name of ['write', 'edit', 'apply_patch', 'read', 'zhao_scar', 'bash-persistent']) {
    assert.equal(shellMutationOf({ name, arguments: pwsh('Set-Content a b') }), undefined, name);
  }
  // Missing/malformed command fields are not guesses.
  assert.equal(shellMutationOf(undefined), undefined);
  assert.equal(shellMutationOf({ name: 'pwsh' }), undefined);
  assert.equal(shellMutationOf({ name: 'pwsh', arguments: null }), undefined);
  assert.equal(shellMutationOf({ name: 'pwsh', arguments: { command: 42 } }), undefined);
  assert.equal(shellMutationOf({ name: 'pwsh', arguments: { command: ['rm', 'x'] } }), undefined);
});

test('a successful recognized shell write invalidates all shell scars but keeps non-shell ones', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  // Non-shell scar on read (isError path).
  for (let i = 0; i < 2; i += 1) observeToolResult(state, execOf(s, 'read', { file_path: 'missing.txt' }), toolFailure());
  const thirdRead = execOf(s, 'read', { file_path: 'missing.txt' });
  assert.equal(checkBeforeTool(state, thirdRead)?.info.code, 'ZHAO_SCAR_BLOCKED');
  // Two different shell scars: pwsh family and bash family.
  const thirdPwsh = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
  const thirdBash = armShell(state, s, 'bash', 'pytest -q', 'pytest  -q');
  assert.equal(inspectScars(state, s).length, 3);
  assert.equal(checkBeforeTool(state, thirdPwsh)?.kind, 'deny');
  assert.equal(checkBeforeTool(state, thirdBash)?.kind, 'deny');
  clock.now += 5_000;

  // Live-like shell-side write: Set-Content ...; Get-Content ... exits 0.
  const write = execOf(s, 'pwsh', pwsh("Set-Content -Path src/app.js -Value 'fixed'; Get-Content -Path src/app.js"));
  const outcome = observeToolResult(state, write, foreground(0));
  assert.deepEqual(outcome, { kind: 'mutated', cleared: 2, via: 'shell', rule: 'file-command' });

  const left = inspectScars(state, s);
  assert.equal(left.length, 1);
  assert.equal(left[0].tool, 'read');
  assert.equal(left[0].errorCode, 'FS_NOT_FOUND');
  assert.equal(checkBeforeTool(state, thirdRead)?.info.code, 'ZHAO_SCAR_BLOCKED');
  // The shell families are released immediately, without forgive or cooldown.
  assert.equal(checkBeforeTool(state, thirdPwsh), undefined);
  assert.equal(checkBeforeTool(state, thirdBash), undefined);
  const summary = scarSenseSummary(state, s);
  assert.equal(summary.count, 1);
  assert.equal(summary.entries[0].tool, 'read');
  assert.equal(summary.blocked, 1);
});

test('an unrecognized successful shell command clears at most its own same-family scar', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  const thirdPwsh = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
  armShell(state, s, 'bash', 'pytest -q', 'pytest  -q');
  clock.now += 1_000;

  // Unrelated read-only command succeeds: nothing changes.
  assert.deepEqual(observeToolResult(state, execOf(s, 'pwsh', pwsh('Write-Output ok')), foreground(0)), { kind: 'ignored' });
  assert.deepEqual(observeToolResult(state, execOf(s, 'pwsh', pwsh('npm run build')), foreground(0)), { kind: 'ignored' });
  assert.deepEqual(observeToolResult(state, execOf(s, 'pwsh', pwsh('git status')), foreground(0)), { kind: 'ignored' });
  assert.equal(inspectScars(state, s).length, 2);
  assert.equal(checkBeforeTool(state, thirdPwsh)?.kind, 'deny');

  // Same-family success clears only its own scar; the other shell tool stays armed.
  assert.equal(observeToolResult(state, execOf(s, 'pwsh', pwsh('npm  test', { description: 'different words' })), foreground(0)).kind, 'cleared');
  let scars = inspectScars(state, s);
  assert.equal(scars.length, 1);
  assert.equal(scars[0].tool, 'bash');
  assert.equal(scars[0].blocked, true);
  assert.equal(checkBeforeTool(state, thirdPwsh), undefined);

  assert.equal(observeToolResult(state, execOf(s, 'bash', bash('pytest  -q')), foreground(0)).kind, 'cleared');
  assert.equal(inspectScars(state, s).length, 0);
});

test('failures, timeouts, signals, control outcomes, incomplete envelopes and legacy mocks never invalidate', () => {
  const s = makeSession();
  const variants = [
    ['plain failure', foreground(1), (o) => o.kind === 'recorded' && o.strikes === 1],
    ['negative exit', foreground(-1), (o) => o.kind === 'recorded' && o.strikes === 1],
    ['timeout', foreground(null, { timedOut: true }), (o) => o.kind === 'recorded' && o.strikes === 1],
    // exitCode 0 with a signal is still a failure, never a success.
    ['signal with exit 0', foreground(0, { signal: 'SIGTERM' }), (o) => o.kind === 'recorded' && o.strikes === 1],
    ['aborted', foreground(0, { aborted: true }), (o) => o.kind === 'ignored-control'],
    ['stopped', foreground(0, { stopped: 'cancelled' }), (o) => o.kind === 'ignored-control'],
    ['sandbox denied', foreground(0, { sandbox: { denied: true } }), (o) => o.kind === 'ignored-control'],
    ['runner failed', foreground(0, { sandbox: { runnerFailed: true } }), (o) => o.kind === 'ignored-control'],
    ['background', { isError: false, value: { kind: 'background', jobId: 'j1' } }, (o) => o.kind === 'ignored-incomplete'],
    ['promoted', { isError: false, value: { kind: 'promoted', jobId: 'j2' } }, (o) => o.kind === 'ignored-incomplete'],
    ['plain-string persistent variant', { isError: false, value: 'ok\n[exit code: 0]' }, (o) => o.kind === 'ignored-incomplete'],
    ['legacy object mock', { isError: false, value: { ok: true } }, (o) => o.kind === 'ignored'],
    ['legacy empty mock', { isError: false }, (o) => o.kind === 'ignored'],
    ['hostile value getter', { isError: false, get value() { throw new Error('boom'); } }, (o) => o.kind === 'ignored-incomplete'],
    ['isError true despite exit-0 value', { isError: true, error: { message: 'boom' }, value: foreground(0).value }, (o) => o.kind === 'recorded'],
  ];
  for (const [name, result, check] of variants) {
    const { state, clock } = clockState();
    const guardThird = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
    clock.now += 1_000;
    const target = execOf(s, 'pwsh', pwsh('Set-Content -Path fixed.txt -Value done'));
    const outcome = observeToolResult(state, target, result);
    assert.ok(check(outcome), `${name}: unexpected outcome ${JSON.stringify(outcome)}`);
    assert.equal(checkBeforeTool(state, guardThird)?.info.code, 'ZHAO_SCAR_BLOCKED', `${name}: guard must stay armed`);
    const blockedNow = inspectScars(state, s).filter((scar) => scar.blocked);
    assert.equal(blockedNow.length, 1, `${name}: exactly the guard stays blocked`);
    assert.equal(blockedNow[0].errorCode, 'EXIT_1', name);
  }

  // A legacy envelope-less success still follows the old rule: it clears only
  // its own key, never other shell families (no structured exit-0 evidence).
  {
    const { state, clock } = clockState();
    const targetArgs = pwsh('Set-Content -Path legacy.txt -Value one', { description: 'a' });
    observeToolResult(state, execOf(s, 'pwsh', targetArgs), foreground(1));
    observeToolResult(state, execOf(s, 'pwsh', targetArgs), foreground(1));
    const otherThird = armShell(state, s, 'bash', 'pytest -q', 'pytest  -q');
    clock.now += 1_000;
    const legacy = observeToolResult(state, execOf(s, 'pwsh', targetArgs), { isError: false });
    assert.equal(legacy.kind, 'cleared');
    const scars = inspectScars(state, s);
    assert.equal(scars.length, 1);
    assert.equal(scars[0].tool, 'bash');
    assert.equal(checkBeforeTool(state, otherThird)?.info.code, 'ZHAO_SCAR_BLOCKED');
  }
});

test('a successful shell write breaks a stale npm-test brake; one later failure only counts once', () => {
  const s = makeSession();
  const fixes = [
    ['git apply fix.patch', 'git-worktree'],
    ['npm install --no-audit --no-fund', 'package-install'],
    ['Set-Content -Path src/app.js -Value fixed', 'file-command'],
  ];
  for (const [fixCommand, rule] of fixes) {
    const { state, clock } = clockState();
    const third = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
    assert.equal(checkBeforeTool(state, third)?.info.code, 'ZHAO_SCAR_BLOCKED', fixCommand);
    clock.now += 1_000;
    const fix = observeToolResult(state, execOf(s, 'pwsh', pwsh(fixCommand)), foreground(0));
    assert.deepEqual(fix, { kind: 'mutated', cleared: 1, via: 'shell', rule }, fixCommand);
    assert.equal(inspectScars(state, s).length, 0, fixCommand);
    assert.equal(checkBeforeTool(state, third), undefined, `${fixCommand}: released`);
    clock.now += 1_000;
    // Still broken after the change: one fresh failure is recorded, not blocked.
    const again = observeToolResult(state, execOf(s, 'pwsh', pwsh('npm test')), foreground(1));
    assert.equal(again.kind, 'recorded', fixCommand);
    assert.equal(again.strikes, 1, fixCommand);
    assert.equal(checkBeforeTool(state, third), undefined, `${fixCommand}: one new failure is not a block`);
    const second = observeToolResult(state, execOf(s, 'pwsh', pwsh('npm  test')), foreground(1));
    assert.equal(second.kind, 'armed', fixCommand);
    assert.equal(checkBeforeTool(state, third)?.info.code, 'ZHAO_SCAR_BLOCKED', `${fixCommand}: two new failures re-arm`);
  }
});

test('a recognized shell write clears its own earlier scar and resets its strikes', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  const command = 'Set-Content -Path retry.txt -Value v1';
  const third = armShell(state, s, 'pwsh', command, 'Set-Content  -Path retry.txt -Value v1');
  assert.equal(checkBeforeTool(state, third)?.info.code, 'ZHAO_SCAR_BLOCKED');
  assert.equal(inspectScars(state, s)[0].strikes, 2);
  clock.now += 60_001; // cooldown elapsed; the condition changed and the same command now succeeds
  const success = observeToolResult(state, execOf(s, 'pwsh', pwsh(command)), foreground(0));
  assert.deepEqual(success, { kind: 'mutated', cleared: 1, via: 'shell', rule: 'file-command' });
  assert.equal(inspectScars(state, s).length, 0);
  assert.equal(checkBeforeTool(state, third), undefined);
  const again = observeToolResult(state, execOf(s, 'pwsh', pwsh(command)), foreground(1));
  assert.equal(again.kind, 'recorded');
  assert.equal(again.strikes, 1);
  assert.equal(checkBeforeTool(state, third), undefined);
});

test('only the leading word and bounded read-only markers are inspected; later write words neither help nor hurt', () => {
  const exec = (command) => execOf(makeSession(), 'pwsh', pwsh(command));
  // A recognized leading command stays recognized regardless of later text.
  assert.equal(shellMutationOf(exec("Set-Content -Path a.txt -Value 'x'; Get-Content a.txt")), 'file-command');
  assert.equal(shellMutationOf(exec('rm -rf dist # Set-Content leftover')), 'file-command');
  assert.equal(shellMutationOf(exec('npm install && npm test')), 'package-install');
  assert.equal(shellMutationOf(exec('git checkout main; npm test')), 'git-worktree');
  // A read-only leading command is not rescued by a write word later on.
  assert.equal(shellMutationOf(exec('Get-Content a; Set-Content b c')), undefined);
  assert.equal(shellMutationOf(exec('npm run build && npm install')), undefined);
  assert.equal(shellMutationOf(exec('git status; git checkout main')), undefined);
  assert.equal(shellMutationOf(exec('printf "Set-Content"\nrm -rf x')), undefined);
  // Only a short prefix is read: a huge trailing argument or leading blank run is fine.
  assert.equal(shellMutationOf(exec(`touch marker.txt ${'x'.repeat(200_000)}`)), 'file-command');
  assert.equal(shellMutationOf(exec(`${' '.repeat(200_000)}rm -rf dist`)), 'file-command');
  // A first word longer than the bounded vocabulary window is abandoned.
  assert.equal(shellMutationOf(exec(`${'a'.repeat(65)} Set-Content`)), undefined);
  assert.equal(shellMutationOf(exec('a'.repeat(300_000))), undefined);
  // Options are skipped lexically; option VALUES can only cause an over-clear.
  assert.equal(shellMutationOf(exec('npm --silent --no-audit install')), 'package-install');
  assert.equal(shellMutationOf(exec('git --no-pager -P checkout main')), 'git-worktree');
  // Known lexical false positives that remain (harmless: only ever clears shell scars):
  assert.equal(shellMutationOf(exec('git -C checkout status')), 'git-worktree');
  assert.equal(shellMutationOf(exec('npm --prefix install test')), 'package-install');
  // Read-only markers veto: git stash list / clean -n / apply --check / --dry-run no longer clear.
  assert.equal(shellMutationOf(exec('git stash list')), undefined);
  assert.equal(shellMutationOf(exec('git clean -n')), undefined);
  assert.equal(shellMutationOf(exec('git apply --check fix.patch')), undefined);
  assert.equal(shellMutationOf(exec('npm install --dry-run')), undefined);
  // The veto is bounded and only reads the first simple command.
  assert.equal(shellMutationOf(exec('git clean -fd; echo --dry-run')), 'git-worktree');
  assert.equal(shellMutationOf(exec(`npm install ${'--flag '.repeat(23)}--dry-run`)), 'package-install');
  assert.equal(shellMutationOf(exec(`npm install ${'--flag '.repeat(22)}--dry-run`)), undefined);
  // Known lexical false negatives (fall back to 0.14 behavior):
  assert.equal(shellMutationOf(exec('git -C repo checkout main')), undefined);
  assert.equal(shellMutationOf(exec('npm --prefix foo install')), undefined);
  assert.equal(shellMutationOf(exec('sudo rm -rf x')), undefined);
  assert.equal(shellMutationOf(exec('cargo fmt')), undefined);
  // Too many option words before a subcommand: abandoned.
  assert.equal(shellMutationOf(exec(`npm ${'-v '.repeat(17)}install`)), undefined);
});

test('a recognized shell write on a fresh session is only a zero-clear; observe mode stays consistent', () => {
  const s = makeSession();
  {
    const { state } = clockState();
    const target = execOf(s, 'pwsh', pwsh('rm -rf dist'));
    const outcome = observeToolResult(state, target, foreground(0));
    assert.deepEqual(outcome, { kind: 'mutated', cleared: 0, via: 'shell', rule: 'file-command' });
    assert.deepEqual(inspectScars(state, s), []);
    assert.equal(scarSenseSummary(state, s), undefined);
    assert.equal(checkBeforeTool(state, target), undefined);
    // The successful command created no scar and did not block anything later.
    const fail = observeToolResult(state, target, foreground(1));
    assert.equal(fail.kind, 'recorded');
    assert.equal(fail.strikes, 1);
  }
  {
    const { state, clock } = clockState({ mode: 'observe' });
    const third = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
    assert.equal(inspectScars(state, s)[0].blocked, false, 'observe mode never blocks');
    assert.equal(checkBeforeTool(state, third), undefined);
    clock.now += 1_000;
    const fix = observeToolResult(state, execOf(s, 'pwsh', pwsh('touch fixed.txt')), foreground(0));
    assert.deepEqual(fix, { kind: 'mutated', cleared: 1, via: 'shell', rule: 'file-command' });
    assert.equal(inspectScars(state, s).length, 0);
  }
});

test('shell-side invalidation is scoped to the session where the successful write ran', () => {
  const s1 = makeSession('session-one');
  const s2 = makeSession('session-two');
  const { state, clock } = clockState({ presets: ['zhao-yuanshen'] });
  const third1 = armShell(state, s1, 'pwsh', 'npm test', 'npm   test');
  const third2 = armShell(state, s2, 'pwsh', 'npm test', 'npm   test');
  assert.equal(checkBeforeTool(state, third1)?.kind, 'deny');
  assert.equal(checkBeforeTool(state, third2)?.kind, 'deny');
  clock.now += 1_000;
  const fix = observeToolResult(state, execOf(s1, 'pwsh', pwsh('New-Item -ItemType Directory -Force build')), foreground(0));
  assert.deepEqual(fix, { kind: 'mutated', cleared: 1, via: 'shell', rule: 'file-command' });
  assert.equal(checkBeforeTool(state, third1), undefined);
  assert.equal(checkBeforeTool(state, third2)?.info.code, 'ZHAO_SCAR_BLOCKED');
  assert.equal(inspectScars(state, s1).length, 0);
  assert.equal(inspectScars(state, s2).length, 1);
  // An untracked session (other preset) is ignored entirely.
  const other = makeSession('other-preset', { agentPreset: 'another-mode' });
  assert.deepEqual(observeToolResult(state, execOf(other, 'pwsh', pwsh('rm -rf x')), foreground(0)), { kind: 'ignored' });
});

test('command text, paths and outputs never leak; map documents the shell-side rule', () => {
  const s = makeSession();
  const { state, clock } = clockState();
  const secret = 'SENTINEL_PATH_7f3a_SECRET';
  const out = 'STDOUT_SENTINEL_42';
  const err = 'STDERR_SENTINEL_43';
  const third = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
  const before = checkBeforeTool(state, third);
  assert.equal(before?.info.code, 'ZHAO_SCAR_BLOCKED');
  const summaryBefore = scarSenseSummary(state, s);
  const statusBefore = executeScarTool(state, { op: 'status' }, execOf(s, 'zhao_scar', { op: 'status' }));
  clock.now += 1_000;
  const write = execOf(s, 'pwsh', pwsh(`Set-Content -Path ${secret}\\notes.txt -Value ${secret}-hunter2`));
  assert.equal(shellMutationOf(write), 'file-command');
  const outcome = observeToolResult(state, write, foreground(0, {}, { stdout: out, stderr: err }));
  const map = executeScarTool(state, { op: 'map' }, execOf(s, 'zhao_scar', { op: 'map' }));
  const statusAfter = executeScarTool(state, { op: 'status' }, execOf(s, 'zhao_scar', { op: 'status' }));
  assert.equal(map.ok, true);
  assert.match(map.text, /shell 侧失效/);
  assert.match(map.text, /Set-Content/);
  assert.match(map.text, /误识别只可能多清 shell 疤痕，不会多拦/);
  const everything = JSON.stringify([outcome, inspectScars(state, s), scarSenseSummary(state, s), map, statusBefore, statusAfter, before]);
  for (const sentinel of [secret, out, err, 'hunter2', 'notes.txt', 'Set-Content']) {
    // 'Set-Content' appears only in the static vocabulary example in map, never as the observed command.
    if (sentinel === 'Set-Content') continue;
    assert.ok(!everything.includes(sentinel), `leaked ${sentinel}`);
  }
  assert.deepEqual(outcome, { kind: 'mutated', cleared: 1, via: 'shell', rule: 'file-command' });
  assert.deepEqual(Object.keys(outcome).sort(), ['cleared', 'kind', 'rule', 'via']);
  // The shell scar (and its command text) is gone; nothing else was stored.
  assert.deepEqual(inspectScars(state, s), []);
  assert.equal(scarSenseSummary(state, s), undefined);
  assert.ok(!JSON.stringify(summaryBefore).includes(secret));
  assert.ok(!JSON.stringify(statusBefore).includes(secret));
  assert.ok(!JSON.stringify(statusBefore).includes('npm test'));
  assert.ok(!before.reason.includes('npm test'));
  assert.ok(!before.reason.includes(secret));
});

test('malformed or throwing arguments fail open and never throw', () => {
  assert.equal(shellMutationOf({ name: 'pwsh', get arguments() { throw new Error('boom'); } }), undefined);
  assert.equal(shellMutationOf({ name: 'pwsh', arguments: { get command() { throw new Error('boom'); } } }), undefined);
  const s = makeSession();
  const { state, clock } = clockState();
  const third = armShell(state, s, 'pwsh', 'npm test', 'npm   test');
  clock.now += 1_000;
  const hostile = { name: 'pwsh', get arguments() { throw new Error('boom'); }, agent: { id: s.id, session: s } };
  const outcome = observeToolResult(state, hostile, foreground(0));
  assert.deepEqual(outcome, { kind: 'ignored-error' });
  assert.equal(checkBeforeTool(state, third)?.info.code, 'ZHAO_SCAR_BLOCKED');
  // A throwing value getter on a recognized command is not success either.
  const target = execOf(s, 'pwsh', pwsh('rm -rf dist'));
  assert.equal(observeToolResult(state, target, { isError: false, get value() { throw new Error('boom'); } }).kind, 'ignored-incomplete');
  assert.equal(checkBeforeTool(state, third)?.info.code, 'ZHAO_SCAR_BLOCKED');
});
