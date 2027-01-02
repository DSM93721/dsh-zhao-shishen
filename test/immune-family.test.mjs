import assert from 'node:assert/strict';
import test from 'node:test';
import {
  callKeyOf,
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  inspectScars,
  isShellFamilyCall,
  normalizeShellCommand,
  observeToolResult,
  scarSenseSummary,
} from '../lib/immune.js';

function makeSession(header = {}) {
  return { id: 'family-session', header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header } };
}
function execOf(session, name, args) {
  return { name, arguments: args, agent: { id: 'family-session', session } };
}
function failure(code = 'EXIT_1', message = 'command failed') {
  return { isError: true, error: { message, info: { name: 'ProbeError', code } }, content: [] };
}
function success() {
  return { isError: false, content: [], value: { ok: true } };
}
const pwsh = (command, extra = {}) => ({ description: 'Run checks', command, ...extra });

test('shell normalization folds only unquoted horizontal whitespace and outer whitespace', () => {
  assert.equal(normalizeShellCommand('  npm   test  ', 'pwsh'), 'npm test');
  assert.equal(normalizeShellCommand('\tnpm\ttest\t', 'bash'), 'npm test');
  assert.equal(normalizeShellCommand('\n\n  npm   test  \r\n', 'pwsh'), 'npm test');
  assert.equal(normalizeShellCommand('npm test\n\n', 'bash'), 'npm test');
  assert.equal(normalizeShellCommand('', 'pwsh'), '');
  assert.equal(normalizeShellCommand('   \t ', 'bash'), '');
  assert.equal(normalizeShellCommand(42, 'pwsh'), undefined);

  // Whitespace inside every quoting form is content, never folded.
  assert.equal(normalizeShellCommand('echo "a   b"', 'bash'), 'echo "a   b"');
  assert.equal(normalizeShellCommand("echo 'a   b'", 'bash'), "echo 'a   b'");
  assert.equal(normalizeShellCommand('Write-Output "a   b"', 'pwsh'), 'Write-Output "a   b"');
  assert.equal(normalizeShellCommand("Write-Output 'a   b'", 'pwsh'), "Write-Output 'a   b'");
  assert.equal(normalizeShellCommand("echo $'a\\'   b'", 'bash'), "echo $'a\\'   b'");

  // Escaped whitespace is a literal character, not a separator.
  assert.equal(normalizeShellCommand('echo a\\ b', 'bash'), 'echo a\\ b');
  assert.equal(normalizeShellCommand('echo a\\  b', 'bash'), 'echo a\\  b');
  assert.notEqual(normalizeShellCommand('echo a\\ b', 'bash'), normalizeShellCommand('echo a\\  b', 'bash'));
  assert.equal(normalizeShellCommand('echo a` b', 'pwsh'), 'echo a` b');
  assert.equal(normalizeShellCommand('echo a`  b', 'pwsh'), 'echo a`  b');
  assert.notEqual(normalizeShellCommand('echo a` b', 'pwsh'), normalizeShellCommand('echo a`  b', 'pwsh'));

  // A quote inside a single-line PowerShell block comment must not change the
  // quote state of the real command that follows it (the comment is at a
  // verified token boundary: preceded by a space).
  assert.equal(normalizeShellCommand("Write-Output <# ' #> 'a   b'", 'pwsh'), "Write-Output 'a   b'");
  assert.equal(normalizeShellCommand('<#c#>Write-Output   a  b', 'pwsh'), 'Write-Output a b');
  // Tight against a command name or bareword, `<#` is literal text in pwsh
  // (Write-Output<#note#> is an unknown command; a<#c#>b prints one argument).
  // Those must NOT be normalized into something that looks equivalent.
  assert.equal(normalizeShellCommand('Write-Output<#note#>  hi', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output a<#c#>b', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output a<#c#> b', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output a<#c#>', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output "a   b" # trailing', 'pwsh'), 'Write-Output "a   b" # trailing');

  // Outside double quotes, bash backticks do not make us fold quoted content:
  // only the unquoted runs between tokens are collapsed.
  assert.equal(normalizeShellCommand('echo `a   b`', 'bash'), 'echo `a b`');

  // Inside double quotes, a nested expansion opens its own quoting context;
  // never guess which spaces are significant there: fall back to the exact key.
  assert.equal(normalizeShellCommand('echo "a $(echo "x   y") b"', 'bash'), undefined);
  assert.equal(normalizeShellCommand('echo "a `echo "x   y"` b"', 'bash'), undefined);
  assert.equal(normalizeShellCommand('echo "a ${x:-"x   y"} b"', 'bash'), undefined);
  assert.equal(normalizeShellCommand('Write-Output "a $(Write-Output "x   y") b"', 'pwsh'), undefined);
  // Escaped or single-quoted `$(`/backtick is literal and stays eligible.
  assert.equal(normalizeShellCommand('echo "a \\$(echo b)"', 'bash'), 'echo "a \\$(echo b)"');
  assert.equal(normalizeShellCommand('echo "a \\`echo b\\`"', 'bash'), 'echo "a \\`echo b\\`"');
  assert.equal(normalizeShellCommand('Write-Output "a `$(Write-Output b)"', 'pwsh'), 'Write-Output "a `$(Write-Output b)"');
  assert.equal(normalizeShellCommand("echo '$(echo   x)'", 'bash'), "echo '$(echo   x)'");
  // A subexpression outside double quotes is ordinary normal-state syntax.
  assert.equal(normalizeShellCommand('Write-Output   $(Write-Output "a   b")', 'pwsh'), 'Write-Output $(Write-Output "a   b")');
});

test('shell normalization refuses multi-line or otherwise ambiguous commands', () => {
  assert.equal(normalizeShellCommand('npm test\nnpm run build', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('echo "a\nb"', 'bash'), undefined);
  assert.equal(normalizeShellCommand("echo 'a\nb'", 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('cat <<EOF\n  a\nEOF', 'bash'), undefined);
  assert.equal(normalizeShellCommand("@'\na\n'@ | node -", 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('echo a\\\n b', 'bash'), undefined);
  assert.equal(normalizeShellCommand('echo a`\n b', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output <#\nnote\n#> hi', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('Write-Output <# unterminated hi', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('cmd --% /c  echo   hi', 'pwsh'), undefined);
  assert.equal(normalizeShellCommand('echo --% /c  echo   hi', 'bash'), 'echo --% /c echo hi');
});

test('callKeyOf merges shell presentation drift but keeps execution-relevant arguments distinct', () => {
  const k = (args, name = 'pwsh') => callKeyOf({ name, arguments: args });
  const base = k(pwsh('npm test'));
  assert.match(base, /^[a-f0-9]{64}$/);
  assert.equal(k(pwsh('npm  test')), base);
  assert.equal(k(pwsh('npm test ')), base);
  assert.equal(k(pwsh('\tnpm\ttest\n')), base);
  assert.equal(k({ description: 'A totally different UI sentence', command: 'npm   test' }), base);
  assert.equal(k({ command: 'npm test' }), base);

  for (const [label, args, name] of [
    ['added flag', pwsh('npm test -- --runInBand'), 'pwsh'],
    ['workdir', pwsh('npm test', { workdir: 'packages/a' }), 'pwsh'],
    ['timeout', pwsh('npm test', { timeoutMs: 5000 }), 'pwsh'],
    ['background', pwsh('npm test', { run_in_background: true }), 'pwsh'],
    ['permission', pwsh('npm test', { sandbox_permissions: 'workspace-write', justification: 'x' }), 'pwsh'],
    ['other shell', pwsh('npm test'), 'bash'],
  ]) {
    assert.notEqual(k(args, name), base, label);
  }
  assert.notEqual(
    k(pwsh('npm test', { workdir: 'packages/a' })),
    k(pwsh('npm test', { workdir: 'packages/b' })),
  );
  assert.notEqual(k(pwsh('echo "a  b"')), k(pwsh('echo "a b"')));
  assert.notEqual(k(pwsh('Write-Output a` b')), k(pwsh('Write-Output a`  b')));

  // Multi-line commands and non-shell calls keep the exact signature.
  assert.notEqual(k(pwsh('npm test\nnpm run build')), k(pwsh('npm test\nnpm run build ')));
  assert.equal(k(pwsh('npm test\nnpm run build')), k(pwsh('npm test\nnpm run build')));
  const readA = k({ file_path: 'a.md', description: 'first' }, 'read');
  const readB = k({ file_path: 'a.md', description: 'second' }, 'read');
  assert.notEqual(readA, readB, 'description is stripped only for eligible shell tools');
  assert.equal(k({ file_path: 'a.md', offset: 1 }, 'read'), k({ offset: 1, file_path: 'a.md' }, 'read'));
  assert.equal(k({ text: 'x'.repeat(33 * 1024) }, 'write'), undefined);

  assert.equal(isShellFamilyCall({ name: 'pwsh', arguments: pwsh('npm test') }), true);
  assert.equal(isShellFamilyCall({ name: 'bash', arguments: { command: 'npm test' } }), true);
  assert.equal(isShellFamilyCall({ name: 'pwsh', arguments: pwsh('npm test\nnpm run build') }), false);
  assert.equal(isShellFamilyCall({ name: 'pwsh', arguments: pwsh('cmd --% a') }), false);
  assert.equal(isShellFamilyCall({ name: 'pwsh', arguments: { command: 7 } }), false);
  assert.equal(isShellFamilyCall({ name: 'read', arguments: { file_path: 'a' } }), false);
});

test('two failures under different descriptions arm one family and block a fresh wording', () => {
  let now = 10_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const first = execOf(session, 'pwsh', { description: 'Run tests', command: 'npm test' });
  const second = execOf(session, 'pwsh', { description: 'Run the test suite', command: 'npm  test' });
  const third = execOf(session, 'pwsh', { description: 'Try tests once more', command: ' npm   test ' });

  assert.equal(observeToolResult(state, first, failure()).kind, 'recorded');
  assert.equal(observeToolResult(state, second, failure()).kind, 'armed');
  const denied = checkBeforeTool(state, third);
  assert.equal(denied.kind, 'deny');
  assert.match(denied.reason, /同一 pwsh 命令/);
  assert.match(denied.reason, /失败 2 次（2 种写法）/);
  assert.match(denied.reason, /不要原样重试或只改写法/);
  assert.match(denied.reason, /zhao_scar/);

  // The whole family is one scar with polymorphism telemetry, not six scars.
  const scars = inspectScars(state, session);
  assert.equal(scars.length, 1);
  assert.equal(scars[0].tool, 'pwsh');
  assert.equal(scars[0].strikes, 2);
  assert.equal(scars[0].forms, 2);
  assert.equal(scars[0].blocked, true);
  assert.equal(scars[0].id, denied.reason.match(/id:"([a-f0-9]{16})"/)[1]);

  // The ENV bridge is unchanged: tool/count/blocked seconds only, no forms or args.
  const summary = scarSenseSummary(state, session, now);
  assert.equal(summary.count, 1);
  assert.equal(summary.blocked, 1);
  assert.deepEqual(Object.keys(summary.entries[0]).sort(), ['blocked', 'blockedForSec', 'lastAt', 'strikes', 'tool']);
  assert.equal(summary.entries[0].tool, 'pwsh');
});

test('whitespace drift no longer buys extra failures; any later variant is denied', () => {
  let now = 1_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const variants = ['npm test', 'npm  test', 'npm test ', ' npm   test', 'npm\ttest', 'npm test\t'];
  let allowedFailures = 0;
  for (const command of variants) {
    now += 1;
    const exec = execOf(session, 'pwsh', pwsh(command));
    if (checkBeforeTool(state, exec)) break;
    observeToolResult(state, exec, failure());
    allowedFailures += 1;
  }
  assert.equal(allowedFailures, 2, '0.12.0 allowed 12; the family signature allows only the strike threshold');
  const denied = checkBeforeTool(state, execOf(session, 'pwsh', pwsh('  npm   test\t')));
  assert.equal(denied.kind, 'deny');
  assert.equal(inspectScars(state, session).length, 1);
});

test('a success in any equivalent form clears the whole family', () => {
  let now = 20_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const first = execOf(session, 'pwsh', pwsh('npm test', { description: 'first' }));
  const second = execOf(session, 'pwsh', pwsh('npm  test', { description: 'second' }));
  observeToolResult(state, first, failure());
  observeToolResult(state, second, failure());
  assert.equal(checkBeforeTool(state, first).kind, 'deny');

  const fixedVariant = execOf(session, 'pwsh', pwsh('npm test ', { description: 'fixed conditions' }));
  assert.equal(observeToolResult(state, fixedVariant, success()).kind, 'cleared');
  assert.deepEqual(inspectScars(state, session), []);
  assert.equal(checkBeforeTool(state, first), undefined);
  assert.equal(checkBeforeTool(state, second), undefined);
});

test('family matching does not cross workdir, flags, shell tools, or quoted content', () => {
  let now = 30_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const base = execOf(session, 'pwsh', pwsh('npm test'));
  observeToolResult(state, base, failure());
  observeToolResult(state, base, failure());
  assert.equal(checkBeforeTool(state, base).kind, 'deny');

  const allowed = [
    execOf(session, 'pwsh', pwsh('npm test', { workdir: 'packages/a' })),
    execOf(session, 'pwsh', pwsh('npm test -- --runInBand')),
    execOf(session, 'bash', { description: 'same words, other shell', command: 'npm test' }),
    execOf(session, 'pwsh', pwsh('npm test\nnpm run build')),
    execOf(session, 'pwsh', pwsh('npm test # note')),
  ];
  for (const candidate of allowed) assert.equal(checkBeforeTool(state, candidate), undefined, JSON.stringify(candidate.arguments));

  // A different workdir is its own signature and can arm independently.
  const otherDir = execOf(session, 'pwsh', pwsh('npm test', { workdir: 'packages/a' }));
  observeToolResult(state, otherDir, failure());
  observeToolResult(state, otherDir, failure());
  assert.equal(checkBeforeTool(state, otherDir).kind, 'deny');
  assert.equal(inspectScars(state, session).length, 2);
});

test('quoted and escaped whitespace stay semantically distinct, and multiline keeps exact signature', () => {
  let now = 40_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const quoted = execOf(session, 'pwsh', pwsh('node -e "console.log(1  +  1)"'));
  observeToolResult(state, quoted, failure());
  observeToolResult(state, quoted, failure());
  assert.equal(checkBeforeTool(state, quoted).kind, 'deny');
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('node -e "console.log(1 + 1)"'))), undefined);
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('node -e "console.log(1   +   1)"'))), undefined);
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('  node   -e   "console.log(1  +  1)"  '))).kind, 'deny');

  const escaped = execOf(session, 'bash', { description: 'escaped space', command: 'echo a\\ b' });
  observeToolResult(state, escaped, failure());
  observeToolResult(state, escaped, failure());
  assert.equal(checkBeforeTool(state, escaped).kind, 'deny');
  assert.equal(checkBeforeTool(state, execOf(session, 'bash', { description: 'separator', command: 'echo a\\  b' })), undefined);

  const heredoc = 'cat <<EOF\n  alpha  beta\nEOF';
  const heredocExec = execOf(session, 'bash', { description: 'heredoc', command: heredoc });
  observeToolResult(state, heredocExec, failure());
  observeToolResult(state, heredocExec, failure());
  assert.equal(checkBeforeTool(state, heredocExec).kind, 'deny');
  assert.equal(checkBeforeTool(state, execOf(session, 'bash', { description: 'indent fix', command: 'cat <<EOF\n    alpha  beta\nEOF' })), undefined);
});

test('forms is bounded, counts distinct raw spellings, and survives cooldown re-arming', () => {
  let now = 50_000;
  const state = createImmuneState({ strikeThreshold: 10, cooldownMs: 1_000, mode: 'observe' }, { now: () => now });
  assert.equal(state.config.strikeThreshold, 10);
  const session = makeSession();
  for (let index = 0; index < 10; index += 1) {
    now += 1;
    const exec = execOf(session, 'pwsh', { description: `wording ${index}`, command: index % 2 === 0 ? 'npm test' : 'npm  test' });
    observeToolResult(state, exec, failure());
  }
  const [scar] = inspectScars(state, session);
  assert.equal(scar.strikes, 10);
  assert.equal(scar.forms, 8, 'distinct original forms are counted up to the bounded cap of 8');
  assert.equal(scar.blocked, false, 'observe mode never claims a block');

  let enforceNow = 60_000;
  const enforce = createImmuneState({ strikeThreshold: 2, cooldownMs: 1_000, ttlMs: 3_600_000 }, { now: () => enforceNow });
  const target = execOf(session, 'pwsh', { description: 'a', command: 'npm test' });
  observeToolResult(enforce, target, failure());
  observeToolResult(enforce, execOf(session, 'pwsh', { description: 'b', command: 'npm  test' }), failure());
  assert.equal(inspectScars(enforce, session)[0].blocked, true);
  enforceNow += 1_001;
  assert.equal(checkBeforeTool(enforce, target), undefined, 'cooldown elapsed');
  const variantAfter = execOf(session, 'pwsh', { description: 'c', command: 'npm test ' });
  assert.equal(observeToolResult(enforce, variantAfter, failure()).kind, 'armed');
  const [rearmed] = inspectScars(enforce, session);
  assert.equal(rearmed.strikes, 3);
  assert.equal(rearmed.forms, 3);
  assert.equal(rearmed.blocked, true);
});

test('status and map expose family semantics and forms without leaking command text', () => {
  let now = 70_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const toolExec = execOf(session, 'zhao_scar', { op: 'status' });
  const map = executeScarTool(state, { op: 'map' }, toolExec);
  assert.equal(map.ok, true);
  assert.match(map.text, /pwsh\/bash/);
  assert.match(map.text, /description/);
  assert.match(map.text, /forms/);

  observeToolResult(state, execOf(session, 'pwsh', { description: 'one', command: 'secret-tool --token abc   def' }), failure('SECRET_CODE', 'secret detail'));
  observeToolResult(state, execOf(session, 'pwsh', { description: 'two', command: 'secret-tool --token abc def' }), failure('SECRET_CODE', 'secret detail'));
  const status = executeScarTool(state, { op: 'status' }, toolExec);
  assert.equal(status.count, 1);
  assert.equal(status.scars[0].forms, 2);
  assert.match(status.text, /tool=pwsh/);
  assert.match(status.text, /err=SECRET_CODE/);
  assert.match(status.text, /strikes=2 forms=2 blockedFor=\d+s/);
  const serialized = JSON.stringify(status);
  assert.ok(!serialized.includes('secret-tool'));
  assert.ok(!serialized.includes('"one"'));
  assert.ok(!serialized.includes('"two"'));
});

test('forgive by id releases the whole family and does not forgive a different family', () => {
  let now = 80_000;
  const state = createImmuneState({ strikeThreshold: 1, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const a = execOf(session, 'pwsh', pwsh('npm test'));
  const b = execOf(session, 'pwsh', pwsh('npm run lint'));
  observeToolResult(state, a, failure());
  observeToolResult(state, b, failure());
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm   test'))).kind, 'deny');
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm   run lint'))).kind, 'deny');
  const testDenied = checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm   test')));
  const testId = testDenied.reason.match(/id:"([a-f0-9]{16})"/)[1];
  const forgiveExec = execOf(session, 'zhao_scar', { op: 'forgive', args: { id: testId } });
  const forgiven = executeScarTool(state, { op: 'forgive', args: { id: testId, reason: 'dependency installed' } }, forgiveExec);
  assert.equal(forgiven.ok, true);
  assert.equal(forgiven.forgiven, 1);
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm  test'))), undefined);
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm run lint'))).kind, 'deny');
});

test('control failures still do not arm a family; TTL bounds family scars', () => {
  let now = 90_000;
  const state = createImmuneState({ strikeThreshold: 1, cooldownMs: 60_000, ttlMs: 5_000 }, { now: () => now });
  const session = makeSession();
  const control = execOf(session, 'pwsh', pwsh('npm test'));
  for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_REJECTED', 'ZHAO_SCAR_BLOCKED']) {
    assert.equal(observeToolResult(state, control, failure(code)).kind, 'ignored-control');
  }
  assert.deepEqual(inspectScars(state, session), []);
  observeToolResult(state, control, failure());
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm  test'))).kind, 'deny');
  now += 5_001;
  assert.deepEqual(inspectScars(state, session), []);
  assert.equal(checkBeforeTool(state, execOf(session, 'pwsh', pwsh('npm test'))), undefined);
});

test('adversarial regressions: typographic quotes, adjacent block comments, ${...}, and extglob fall back', () => {
  const key = (name, command) => callKeyOf({ name, arguments: { description: 'd', command } });
  const pairs = [
    ['pwsh', 'Write-Output “a  b”', 'Write-Output “a b”'],
    ['pwsh', 'Write-Output ‘a  b’', 'Write-Output ‘a b’'],
    ['pwsh', 'Write-Output „x  y“', 'Write-Output „x y“'],
    ['pwsh', "Write-Output “don't  stop  it's  a  b”", "Write-Output “don't  stop  it's a b”"],
    ['pwsh', 'Write-Output<#note#>  hi', 'Write-Output hi'],
    ['pwsh', 'Write-Output a<#c#>b', 'Write-Output a b'],
    ['pwsh', 'Write-Output a<#c#> "b  c"', 'Write-Output a "b  c"'],
    // A backtick-escaped space/tab/;/| keeps the token open in real pwsh 7.7,
    // so a following <#...#> is literal text, not a token-start comment.
    ['pwsh', 'Write-Output a` <#c#> b', 'Write-Output a`  b'],
    ['pwsh', 'Write-Output a`\t<#c#> b', 'Write-Output a`\t b'],
    ['pwsh', 'Write-Output a`;<#c#>b', 'Write-Output a`; b'],
    ['pwsh', 'Write-Output a`|<#c#>b', 'Write-Output a`| b'],
    ['pwsh', 'Write-Output ${a  b}', 'Write-Output ${a b}'],
    ['bash', 'unset x; y=${x:-a  b}; test "$y" = "a b"', 'unset x; y=${x:-a b}; test "$y" = "a b"'],
    ['bash', "x='a  b'; printf '[%s]' ${x/a  b/c}", "x='a  b'; printf '[%s]' ${x/a b/c}"],
    ['bash', "shopt -s extglob; x='a  b'; [[ $x == @(a  b|x) ]]", "shopt -s extglob; x='a  b'; [[ $x == @(a b|x) ]]"],
  ];
  for (const [tool, left, right] of pairs) {
    assert.equal(normalizeShellCommand(left, tool), undefined, left);
    assert.notEqual(key(tool, left), key(tool, right), `${tool}: ${left}`);
  }
  // Verified token-start comments still normalize; ordinary commands still normalize.
  assert.equal(normalizeShellCommand('<#c#>Write-Output   a  b', 'pwsh'), 'Write-Output a b');
  // Two spaces after the backtick: only the first is escaped; the second is a real
  // separator, so this <#...#> really is a comment and may be skipped.
  assert.equal(normalizeShellCommand('Write-Output a`  <#c#> b', 'pwsh'), 'Write-Output a`  b');
  assert.equal(normalizeShellCommand('Write-Output "a   b"', 'pwsh'), 'Write-Output "a   b"');
  assert.equal(normalizeShellCommand('Write-Output hi', 'pwsh'), 'Write-Output hi');
  // The raw 32 KiB cap still applies before a shell call can use a family key.
  const padded = { description: `d${' '.repeat(17_000)}`, command: `${' '.repeat(17_000)}npm test${' '.repeat(17_000)}` };
  assert.equal(callKeyOf({ name: 'pwsh', arguments: padded }), undefined);
  assert.equal(callKeyOf({ name: 'pwsh', arguments: { description: 'normal', command: 'npm test' } }).length, 64);
});

test('adversarial regressions: an unclassified command failure never blocks or is cleared by a different command', () => {
  const cases = [
    ['pwsh', 'Write-Output<#note#>  hi', 'Write-Output hi'],
    ['pwsh', 'Write-Output “a  b”', 'Write-Output “a b”'],
    ['pwsh', 'Get-Item C:\\Windows\\win.ini` <#c#>', 'Get-Item C:\\Windows\\win.ini` '],
    ['bash', 'unset x; y=${x:-a  b}; test "$y" = "a b"', 'unset x; y=${x:-a b}; test "$y" = "a b"'],
    ['bash', "shopt -s extglob; x='a  b'; [[ $x == @(a  b|x) ]]", "shopt -s extglob; x='a  b'; [[ $x == @(a b|x) ]]"],
  ];
  for (const [tool, failingText, succeedingText] of cases) {
    let now = 100_000;
    const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
    const session = makeSession();
    const failing = execOf(session, tool, pwsh(failingText));
    const succeeding = execOf(session, tool, pwsh(succeedingText));
    assert.notEqual(callKeyOf(failing), callKeyOf(succeeding), failingText);
    observeToolResult(state, failing, failure());
    now += 1;
    observeToolResult(state, failing, failure());
    now += 1;
    assert.equal(checkBeforeTool(state, failing)?.info?.code, 'ZHAO_SCAR_BLOCKED', failingText);
    // The different, ordinary command is not blocked ...
    assert.equal(checkBeforeTool(state, succeeding), undefined, succeedingText);
    // ... and its success cannot clear the unrelated failing command's scar.
    assert.equal(observeToolResult(state, succeeding, success()).kind, 'ignored');
    assert.equal(checkBeforeTool(state, failing)?.info?.code, 'ZHAO_SCAR_BLOCKED', 'succeeding command must not clear A');
  }
});
