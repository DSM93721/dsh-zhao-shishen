import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BEHAVIOR_MAX_EVENTS,
  BEHAVIOR_MIN_DISTINCT,
  BEHAVIOR_MIN_FAILURES,
  BEHAVIOR_WINDOW_MS,
  apply as applyImmune,
  behaviorStallSummary,
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  forgiveScars,
  inspectScars,
  normalizeConfig,
  observeToolResult,
  scarSenseSummary,
} from '../lib/immune.js';
import { apply as applyEnv } from '../lib/env-context.js';
import { registerScarSense, unregisterScarSense } from '../lib/scar-sense.js';

function makeSession(id = 'behavior-session', header = {}) {
  return { id, header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header } };
}
function execOf(session, name, args) {
  return { name, arguments: args, agent: { id: session.id, session } };
}
function foreground(exitCode, extra = {}) {
  return {
    isError: false,
    content: [{ type: 'text', text: `[exit code: ${exitCode}]` }],
    value: {
      kind: 'foreground', cwd: 'C:\\probe', exitCode, signal: null, timedOut: false, aborted: false,
      timeoutMs: 120_000, stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false }, ...extra,
    },
  };
}
function toolFailure(code = 'FS_NOT_FOUND', message = 'not found') {
  return { isError: true, error: { message, info: { name: 'ProbeError', code } }, content: [] };
}
function clockState(extra = {}) {
  const clock = { now: 1_000_000 };
  const state = createImmuneState(
    { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000, ...extra },
    { now: () => clock.now },
  );
  return { state, clock };
}
const pwsh = (command, extra = {}) => ({ description: 'run', command, ...extra });
const SHELL_FAILS = [
  'npm test -- --grep alpha',
  'npm run build',
  'npx tsc --noEmit',
  'Get-Item C:\\probe\\missing.txt -ErrorAction Stop',
  'npm run lint',
  'npm run typecheck',
];
function failShell(state, session, command, extra = {}) {
  return observeToolResult(state, execOf(session, 'pwsh', pwsh(command, extra)), foreground(1));
}
function okShell(state, session, command, extra = {}) {
  return observeToolResult(state, execOf(session, 'pwsh', pwsh(command, extra)), foreground(0));
}
function failRead(state, session, file) {
  return observeToolResult(state, execOf(session, 'read', { file_path: `C:\\probe\\${file}` }), toolFailure());
}
function failTool(state, session, name, args) {
  return observeToolResult(state, execOf(session, name, args), toolFailure());
}

test('behavior stall constants are fixed, bounded and exported for review', () => {
  assert.equal(BEHAVIOR_WINDOW_MS, 600_000);
  assert.equal(BEHAVIOR_MIN_FAILURES, 4);
  assert.equal(BEHAVIOR_MIN_DISTINCT, 3);
  assert.equal(BEHAVIOR_MAX_EVENTS, 16);
});

test('cross-signature shell failures surface a read-only loop summary without arming scars or blocking', () => {
  const { state, clock } = clockState();
  const s = makeSession('loop-shell');
  for (let index = 0; index < 3; index += 1) {
    const outcome = failShell(state, s, SHELL_FAILS[index]);
    assert.equal(outcome.kind, 'recorded');
    assert.equal(outcome.strikes, 1);
    assert.equal(behaviorStallSummary(state, s), undefined);
    assert.equal(scarSenseSummary(state, s), undefined);
    clock.now += 30_000;
  }
  const fourth = failShell(state, s, SHELL_FAILS[3]);
  assert.equal(fourth.kind, 'recorded');
  assert.equal(fourth.strikes, 1);
  const loop = behaviorStallSummary(state, s);
  assert.deepEqual(loop, { state: 'stall', failures: 4, distinct: 4, spanMs: 90_000 });
  // No scar reached the threshold: scar= stays silent, only the loop cue exists.
  assert.equal(inspectScars(state, s).every((scar) => scar.strikes === 1 && scar.blocked === false), true);
  assert.deepEqual(scarSenseSummary(state, s), {
    count: 0, blocked: 0, entries: [], loop: { state: 'stall', failures: 4, distinct: 4, spanMs: 90_000 },
  });
  // Read-only: a brand new command is not blocked, and a fifth distinct failure is only recorded.
  assert.equal(checkBeforeTool(state, execOf(s, 'pwsh', pwsh('npm run verify'))), undefined);
  clock.now += 30_000;
  const fifth = failShell(state, s, SHELL_FAILS[4]);
  assert.equal(fifth.kind, 'recorded');
  assert.equal(behaviorStallSummary(state, s).failures, 5);
  // A same-signature success removes only that signature's failure events.
  const resolved = okShell(state, s, SHELL_FAILS[0]);
  assert.equal(resolved.kind, 'cleared');
  assert.equal(state.behaviors.get(s).events.length, 4);
  // 0.17.0: that success is a non-failure outcome right after the newest failure,
  // so the public cue goes quiet first (the ledger still holds four events).
  assert.equal(behaviorStallSummary(state, s), undefined);
  // An ordinary non-mutating success is not workspace progress and removes nothing.
  assert.equal(okShell(state, s, 'Write-Output ok').kind, 'ignored');
  assert.equal(state.behaviors.get(s).events.length, 4);
  assert.equal(behaviorStallSummary(state, s), undefined);
  // The next counted failure re-arms the same ledger: 4 old events + 1 new one.
  clock.now += 10_000;
  assert.equal(failShell(state, s, SHELL_FAILS[5]).kind, 'recorded');
  assert.deepEqual(behaviorStallSummary(state, s), { state: 'stall', failures: 5, distinct: 5, spanMs: 100_000 });
  // The cue carries three integers and a fixed word only: no commands, tools, paths or hashes.
  const serialized = JSON.stringify({ loop: behaviorStallSummary(state, s), summary: scarSenseSummary(state, s) });
  assert.doesNotMatch(serialized, /npm|npx|Get-Item|pwsh|missing|probe|[a-f0-9]{32}/i);
});

test('stall requires both enough failures and enough distinct signatures', () => {
  // Four failures of one shell family: distinct stays 1, so there is a scar but no loop cue.
  {
    const { state, clock } = clockState();
    const s = makeSession('same-family');
    for (const [command, description] of [['npm test', 'a'], ['npm  test', 'b'], [' npm test ', 'c'], ['npm test', 'd']]) {
      const outcome = failShell(state, s, command, { description });
      assert.equal(outcome.strikes >= 1, true);
      clock.now += 1_000;
    }
    assert.equal(behaviorStallSummary(state, s), undefined);
    const summary = scarSenseSummary(state, s);
    assert.equal(summary.count, 1);
    assert.equal('loop' in summary, false);
    assert.ok(checkBeforeTool(state, execOf(s, 'pwsh', pwsh('npm  test', { description: 'e' }))));
  }
  // Three distinct failures: below the failure floor.
  {
    const { state } = clockState();
    const s = makeSession('three-fails');
    for (let index = 0; index < 3; index += 1) failShell(state, s, SHELL_FAILS[index]);
    assert.equal(behaviorStallSummary(state, s), undefined);
    assert.equal(scarSenseSummary(state, s), undefined);
  }
  // Four failures but only two distinct signatures: no loop cue (the scars still arm as before).
  {
    const { state } = clockState();
    const s = makeSession('two-distinct');
    failShell(state, s, SHELL_FAILS[0]);
    failShell(state, s, SHELL_FAILS[1]);
    failShell(state, s, SHELL_FAILS[0]);
    failShell(state, s, SHELL_FAILS[1]);
    assert.equal(behaviorStallSummary(state, s), undefined);
    const summary = scarSenseSummary(state, s);
    assert.equal(summary.count, 2);
    assert.equal('loop' in summary, false);
  }
  // Four failures from three distinct signatures: both the armed scar and the loop cue appear.
  {
    const { state } = clockState();
    const s = makeSession('three-distinct');
    failShell(state, s, SHELL_FAILS[0]);
    failShell(state, s, SHELL_FAILS[1]);
    failShell(state, s, SHELL_FAILS[2]);
    failShell(state, s, SHELL_FAILS[0]);
    const loop = behaviorStallSummary(state, s);
    assert.equal(loop.failures, 4);
    assert.equal(loop.distinct, 3);
    const summary = scarSenseSummary(state, s);
    assert.equal(summary.count, 1);
    assert.equal(summary.entries[0].strikes, 2);
    assert.deepEqual(summary.loop, loop);
  }
});

test('the sliding window and the per-session event cap bound behavior history', () => {
  const { state, clock } = clockState();
  const s = makeSession('window');
  const start = clock.now;
  for (let index = 0; index < 4; index += 1) {
    failShell(state, s, SHELL_FAILS[index]);
    if (index < 3) clock.now += 60_000;
  }
  assert.equal(behaviorStallSummary(state, s).spanMs, 180_000);
  // One millisecond before the oldest event leaves the 10-minute window: still four events.
  clock.now = start + BEHAVIOR_WINDOW_MS - 1;
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  // Exactly at the window edge the oldest event is stale (strictly younger events stay).
  clock.now = start + BEHAVIOR_WINDOW_MS;
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);
  // A fresh failure then joins the three survivors of the window and crosses the floor again.
  failShell(state, s, SHELL_FAILS[4]);
  const renewed = behaviorStallSummary(state, s);
  assert.equal(renewed.failures, 4);
  assert.equal(renewed.distinct, 4);
  assert.equal(renewed.spanMs, 600_000 - 60_000);

  // Twenty distinct failures keep only the newest sixteen events.
  const capped = clockState();
  const many = makeSession('cap');
  for (let index = 0; index < 20; index += 1) failShell(capped.state, many, `custom-check-${index}`);
  const loop = behaviorStallSummary(capped.state, many);
  assert.equal(loop.failures, BEHAVIOR_MAX_EVENTS);
  assert.equal(loop.distinct, BEHAVIOR_MAX_EVENTS);
  assert.equal(scarSenseSummary(capped.state, many).loop.failures, 16);
});

test('only counted failures feed behavior history; control, incomplete, soft and oversized calls do not', () => {
  const { state } = clockState();
  const s = makeSession('counted-only');
  // Three genuine counted failures: two structured shell failures and one isError tool failure.
  assert.equal(failShell(state, s, SHELL_FAILS[0]).strikes, 1);
  assert.equal(failRead(state, s, 'a.md').strikes, 1);
  assert.equal(failShell(state, s, SHELL_FAILS[1]).strikes, 1);
  assert.equal(behaviorStallSummary(state, s), undefined);

  const ignored = [
    observeToolResult(state, execOf(s, 'pwsh', pwsh('Get-Content a.txt')), foreground(1, { aborted: true })),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('Get-Content b.txt')), foreground(1, { stopped: 'user-stop' })),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('Get-Content c.txt')), foreground(1, { sandbox: { denied: true } })),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('Get-Content d.txt')), foreground(1, { sandbox: { runnerFailed: true } })),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('npm run bg')), { isError: false, content: [], value: { kind: 'background' } }),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('npm run bgb')), { isError: false, content: [], value: { kind: 'promoted' } }),
    observeToolResult(state, execOf(s, 'pwsh', pwsh('npm run text')), { isError: false, content: [], value: 'plain text only' }),
    observeToolResult(state, execOf(s, 'read', { file_path: 'C:\\probe\\ctl.md' }), {
      isError: true, error: { message: 'blocked', info: { name: 'Control', code: 'SANDBOX_UNAVAILABLE' } }, content: [],
    }),
    failTool(state, s, 'read', { file_path: 'C:\\probe\\huge.md', blob: 'x'.repeat(40_000) }),
    observeToolResult(state, execOf(s, 'read', { file_path: 'C:\\probe\\ok.md' }), { isError: false, content: [] }),
  ];
  assert.deepEqual(ignored.map((outcome) => outcome.kind), [
    'ignored-control', 'ignored-control', 'ignored-control', 'ignored-control',
    'ignored-incomplete', 'ignored-incomplete', 'ignored-incomplete', 'ignored-control', 'ignored', 'ignored',
  ]);
  assert.equal(behaviorStallSummary(state, s), undefined);
  // A fourth genuine failure (ordinary isError tool failure) crosses the floor; ignored ones never counted.
  assert.equal(failRead(state, s, 'd.md').kind, 'recorded');
  const loop = behaviorStallSummary(state, s);
  assert.equal(loop.failures, 4);
  assert.equal(loop.distinct, 4);
});

test('observed workspace progress clears the history; ordinary successes only resolve their own signature', () => {
  const { state } = clockState();
  const s = makeSession('progress');
  // Built-in edit success clears the whole failure episode.
  failShell(state, s, SHELL_FAILS[0]);
  failRead(state, s, 'a.md');
  failShell(state, s, SHELL_FAILS[1]);
  failRead(state, s, 'b.md');
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  const edited = observeToolResult(state, execOf(s, 'edit', { file_path: 'C:\\probe\\a.md', old_string: 'a', new_string: 'b' }), { isError: false, content: [] });
  assert.equal(edited.kind, 'mutated');
  assert.equal(behaviorStallSummary(state, s), undefined);
  // The edit still does not create or clear non-shell scars; it only drops the shell ones as before.
  assert.equal(inspectScars(state, s).some((scar) => scar.tool === 'read'), true);
  assert.equal(inspectScars(state, s).some((scar) => scar.tool === 'pwsh'), false);

  // Recognized shell-side mutation success clears the whole failure episode too.
  failShell(state, s, SHELL_FAILS[2]);
  failRead(state, s, 'c.md');
  failShell(state, s, SHELL_FAILS[3]);
  failRead(state, s, 'd.md');
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  const shellEdit = okShell(state, s, 'Set-Content -Path out.txt -Value x');
  assert.equal(shellEdit.kind, 'mutated');
  assert.equal(shellEdit.rule, 'file-command');
  assert.equal(behaviorStallSummary(state, s), undefined);

  // Same-signature success removes only that signature; other successes leave the rest.
  failShell(state, s, SHELL_FAILS[0]);
  failShell(state, s, SHELL_FAILS[1]);
  failShell(state, s, SHELL_FAILS[2]);
  assert.equal(behaviorStallSummary(state, s), undefined);
  const resolved = okShell(state, s, SHELL_FAILS[0]);
  assert.equal(resolved.kind, 'cleared');
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(okShell(state, s, 'Write-Output ok').kind, 'ignored');
  failShell(state, s, SHELL_FAILS[3]);
  assert.equal(behaviorStallSummary(state, s), undefined);
  failShell(state, s, SHELL_FAILS[4]);
  assert.deepEqual(behaviorStallSummary(state, s), { state: 'stall', failures: 4, distinct: 4, spanMs: 0 });

  // A cancelled edit or a read-only str_replace_editor view is not progress.
  const cancelled = observeToolResult(state, execOf(s, 'edit', { file_path: 'C:\\probe\\c.md', old_string: 'a', new_string: 'b' }), { isError: false, content: [], value: { cancelled: true } });
  assert.equal(cancelled.kind, 'ignored');
  const view = observeToolResult(state, execOf(s, 'str_replace_editor', { command: 'view', path: 'C:\\probe\\c.md' }), { isError: false, content: [] });
  assert.equal(view.kind, 'ignored');
  // Neither a cancelled edit nor a read-only view counts as progress, but both
  // are non-failure outcomes: the 0.17.0 activity gate hides the cue while the
  // four-event ledger stays intact until the next counted failure re-arms it.
  assert.equal(state.behaviors.get(s).events.length, 4);
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(okShell(state, s, SHELL_FAILS[5]).kind, 'ignored');
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(state.behaviors.get(s).events.length, 4);
});

test('forgive clears matching behavior events and survives use of the zhao_scar tool', () => {
  const { state } = clockState();
  const s = makeSession('forgive');
  failShell(state, s, 'npm test', { description: 'first' });
  failShell(state, s, 'npm  test', { description: 'second' });
  failRead(state, s, 'a.md');
  failShell(state, s, 'npm run build');
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  const armed = inspectScars(state, s).find((scar) => scar.blocked === true);
  assert.ok(armed);
  // Forgiving by id drops that signature's events; the remaining two fall below the floor.
  const forgiven = executeScarTool(state, { op: 'forgive', args: { id: armed.id } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
  assert.equal(forgiven.ok, true);
  assert.equal(forgiven.forgiven, 1);
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);

  // Rebuild with three signatures where two are armed; forgiving one tool keeps the others' events.
  failShell(state, s, 'npm test');
  failRead(state, s, 'a.md');
  failShell(state, s, 'npm run build');
  failShell(state, s, 'npm test');
  // Two events survived the id-scoped forgive; rebuilding adds four more.
  assert.equal(behaviorStallSummary(state, s).failures, 6);
  assert.equal(forgiveScars(state, s, { tool: 'read' }), 1);
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.deepEqual(scarSenseSummary(state, s).entries.map((entry) => entry.tool).sort(), ['pwsh', 'pwsh']);
  assert.equal('loop' in scarSenseSummary(state, s), false);

  // New failure of a different signature makes four again; forgiving pwsh removes all pwsh events.
  failRead(state, s, 'b.md');
  assert.equal(behaviorStallSummary(state, s).failures, 5);
  assert.equal(forgiveScars(state, s, { tool: 'pwsh' }), 2);
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);

  // Unknown id is a no-op for behavior history.
  failShell(state, s, 'npm run lint');
  failRead(state, s, 'c.md');
  failShell(state, s, 'npm run typecheck');
  failRead(state, s, 'd.md');
  assert.equal(behaviorStallSummary(state, s).failures, 5);
  assert.equal(forgiveScars(state, s, { id: 'ffffffffffffffff' }), 0);
  assert.equal(behaviorStallSummary(state, s).failures, 5);

  // Forgive all clears scars and behavior history together.
  assert.equal(forgiveScars(state, s, { all: true }), 5);
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);
});

test('behavior history is per session, follows preset/subagent tracking, and works in observe mode', () => {
  const { state } = clockState();
  const first = makeSession('iso-first');
  const second = makeSession('iso-second');
  const foreign = makeSession('iso-foreign', { agentPreset: 'other-preset' });
  const sub = makeSession('iso-sub', { origin: 'subagent' });
  for (let index = 0; index < 4; index += 1) failRead(state, first, `first-${index}.md`);
  for (let index = 0; index < 3; index += 1) failRead(state, second, `second-${index}.md`);
  assert.equal(behaviorStallSummary(state, first).failures, 4);
  assert.equal(behaviorStallSummary(state, second), undefined);
  failRead(state, second, 'second-extra-0.md');
  assert.equal(behaviorStallSummary(state, second).failures, 4);
  for (let index = 0; index < 4; index += 1) {
    assert.deepEqual(failRead(state, foreign, `foreign-${index}.md`), { kind: 'ignored' });
    assert.deepEqual(failRead(state, sub, `sub-${index}.md`), { kind: 'ignored' });
  }
  assert.equal(behaviorStallSummary(state, foreign), undefined);
  assert.equal(behaviorStallSummary(state, sub), undefined);
  assert.equal(scarSenseSummary(state, foreign), undefined);

  // observe mode never blocks but still surfaces the read-only stall cue.
  const observe = createImmuneState({ presets: ['zhao-yuanshen'], mode: 'observe' });
  const s = makeSession('observe-mode');
  for (let index = 0; index < 4; index += 1) failShell(observe, s, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(observe, s).failures, 4);
  assert.equal(scarSenseSummary(observe, s).loop.state, 'stall');
  assert.equal(checkBeforeTool(observe, execOf(s, 'pwsh', pwsh(SHELL_FAILS[0]))), undefined);

  // includeSubagents:true opts a subagent session into tracking (behavior follows the same gate).
  const included = createImmuneState({ presets: ['zhao-yuanshen'], includeSubagents: true });
  const trackedSub = makeSession('included-sub', { origin: 'subagent' });
  for (let index = 0; index < 4; index += 1) failRead(included, trackedSub, `included-${index}.md`);
  assert.equal(behaviorStallSummary(included, trackedSub).failures, 4);
});

test('immune plugin publishes loop=stall to ENV and dispose removes the read-only cue', () => {
  const handlers = new Map();
  const immuneCtx = {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    tools: { register() { return () => {}; } },
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const disposeImmune = applyImmune(immuneCtx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000 });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = makeSession('loop-bridge');
  const emit = (name, args, result) => {
    const exec = execOf(session, name, args);
    for (const handler of handlers.get('tools/result') || []) handler(exec, result);
  };
  const card = () => contexts[0].text({ session });
  try {
    for (let index = 0; index < 3; index += 1) emit('pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    assert.doesNotMatch(card(), /loop=|scar=/);
    emit('pwsh', pwsh(SHELL_FAILS[3]), foreground(1));
    const loopLine = card().split('\n').find((line) => line.startsWith('loop='));
    assert.match(loopLine, /^loop=stall\(fails=4,distinct=4,span=\d+m\)$/);
    assert.doesNotMatch(card(), /scar=/);
    assert.doesNotMatch(card(), /npm|npx|Get-Item|missing\.txt|pwsh/);

    // Same-signature success resolves one failure; the cue disappears until another failure crosses the floor.
    emit('pwsh', pwsh(SHELL_FAILS[0]), foreground(0));
    assert.doesNotMatch(card(), /loop=|scar=/);
    emit('read', { file_path: 'C:\\probe\\extra.md' }, toolFailure());
    assert.match(card(), /^loop=stall\(fails=4,distinct=4,span=\d+m\)$/m);
    // Dispose removes the bridge, so ENV falls silent immediately.
    disposeImmune();
    assert.doesNotMatch(card(), /loop=|scar=/);
  } finally {
    disposeImmune();
    disposeEnv();
  }
});

test('ENV loop rendering is bounded, follows the feedback switch, tolerates malformed input and yields budget to scar', () => {
  const contextFor = (config) => {
    const contexts = [];
    const dispose = applyEnv({
      systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
      on() { return () => {}; },
      get() { return undefined; },
    }, { network: false, ...config });
    return { definition: contexts[0], dispose };
  };
  const session = makeSession('loop-render');
  const loopSummary = (loop) => ({ count: 0, blocked: 0, entries: [], loop });
  let dispose = registerScarSense(session, () => loopSummary({ state: 'stall', failures: 4, distinct: 3, spanMs: 305_000 }));
  try {
    const on = contextFor({ sensors: ['feedback'] });
    assert.match(on.definition.text({ session }), /^loop=stall\(fails=4,distinct=3,span=5m\)$/m);
    on.dispose();
    const off = contextFor({ sensors: ['plan'] });
    assert.doesNotMatch(off.definition.text({ session }), /loop=/);
    off.dispose();
    // Budget: the loop line costs line.length + 1 = 39; 39 admits it, 38 evicts it by name.
    const enough = contextFor({ sensors: ['feedback'], optionalBudget: 39 });
    assert.match(enough.definition.text({ session }), /^loop=stall\(/m);
    assert.doesNotMatch(enough.definition.text({ session }), /evicted=/);
    enough.dispose();
    const tight = contextFor({ sensors: ['feedback'], optionalBudget: 38 });
    const tightText = tight.definition.text({ session });
    assert.doesNotMatch(tightText, /loop=stall/);
    assert.match(tightText, /evicted=loop$/);
    tight.dispose();
    // Rounding is bounded to 1..999 minutes.
    dispose();
    for (const [spanMs, expected] of [[0, '1m'], [29_000, '1m'], [30_000, '1m'], [90_000, '2m'], [1e12, '999m']]) {
      dispose = registerScarSense(session, () => loopSummary({ state: 'stall', failures: 4, distinct: 3, spanMs }));
      const ctx = contextFor({ sensors: ['feedback'] });
      assert.match(ctx.definition.text({ session }), new RegExp(`^loop=stall\\(fails=4,distinct=3,span=${expected}\\)$`, 'm'), String(spanMs));
      ctx.dispose();
      dispose();
    }
    // Malformed summaries never render a loop line and never break the ENV card.
    const malformed = [
      null, 'stall', [], {}, { state: 'other', failures: 4, distinct: 3, spanMs: 1 },
      { state: 'stall', failures: 0, distinct: 0, spanMs: 1 },
      { state: 'stall', failures: '4', distinct: 3, spanMs: 1 },
      { state: 'stall', failures: 4.5, distinct: 3, spanMs: 1 },
      { state: 'stall', failures: 1000, distinct: 3, spanMs: 1 },
      { state: 'stall', failures: 4, distinct: 0, spanMs: 1 },
      { state: 'stall', failures: 4, distinct: 5, spanMs: 1 },
      { state: 'stall', failures: 4, distinct: 3, spanMs: -1 },
      { state: 'stall', failures: 4, distinct: 3, spanMs: Infinity },
      { state: 'stall', failures: 4, distinct: 3, spanMs: '5000' },
    ];
    for (const loop of malformed) {
      dispose = registerScarSense(session, () => (loop === null ? { count: 0, blocked: 0, entries: [], loop: null } : { count: 0, blocked: 0, entries: [], loop }));
      const ctx = contextFor({ sensors: ['feedback'] });
      const text = ctx.definition.text({ session });
      assert.match(text, /^\[ENV\]/);
      assert.doesNotMatch(text, /loop=/, JSON.stringify(loop));
      ctx.dispose();
      dispose();
    }
    // A summary without loop keeps the old scar-only rendering; with both, scar survives a tight budget.
    dispose = registerScarSense(session, () => ({ count: 1, blocked: 0, entries: [{ tool: 'read', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 1 }] }));
    let ctx = contextFor({ sensors: ['feedback'] });
    assert.match(ctx.definition.text({ session }), /^scar=struck:read$/m);
    assert.doesNotMatch(ctx.definition.text({ session }), /loop=/);
    ctx.dispose();
    dispose();
    dispose = registerScarSense(session, () => ({
      count: 1, blocked: 0, entries: [{ tool: 'read', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 1 }],
      loop: { state: 'stall', failures: 4, distinct: 3, spanMs: 60_000 },
    }));
    ctx = contextFor({ sensors: ['feedback'] });
    assert.match(ctx.definition.text({ session }), /^scar=struck:read$/m);
    assert.match(ctx.definition.text({ session }), /^loop=stall\(fails=4,distinct=3,span=1m\)$/m);
    ctx.dispose();
    ctx = contextFor({ sensors: ['feedback'], optionalBudget: 20 });
    const lowered = ctx.definition.text({ session });
    assert.match(lowered, /^scar=struck:read$/m);
    assert.doesNotMatch(lowered, /loop=stall/);
    assert.match(lowered, /evicted=loop/);
    ctx.dispose();
  } finally {
    if (typeof dispose === 'function') dispose();
    unregisterScarSense(session);
  }
});

test('adversarial hardening: throwing scar/loop getters drop only their own lines; older provider resumes after removal', () => {
  const session = makeSession('rt-getter');
  const contexts = [];
  const disposeEnv = applyEnv({
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  }, { network: false, sensors: ['feedback'], presets: ['zhao-yuanshen'] });
  let disposeHealthy = null;
  let disposeBad = null;
  try {
    disposeHealthy = registerScarSense(session, () => ({
      count: 1, blocked: 0, entries: [{ tool: 'read', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 1 }],
      loop: { state: 'stall', failures: 4, distinct: 3, spanMs: 60_000 },
    }));
    let text = contexts[0].text({ session });
    assert.match(text, /^scar=struck:read$/m);
    assert.match(text, /^loop=stall\(fails=4,distinct=3,span=1m\)$/m);
    disposeBad = registerScarSense(session, () => ({
      get count() { throw new Error('count-boom'); },
      get loop() { throw new Error('loop-boom'); },
    }));
    text = contexts[0].text({ session });
    assert.match(text, /^\[ENV\]/);
    assert.doesNotMatch(text, /scar=|loop=|evicted=loop/);
    disposeBad();
    disposeBad = null;
    text = contexts[0].text({ session });
    assert.match(text, /^scar=struck:read$/m);
    assert.match(text, /^loop=stall\(fails=4,distinct=3,span=1m\)$/m);
  } finally {
    if (typeof disposeBad === 'function') disposeBad();
    if (typeof disposeHealthy === 'function') disposeHealthy();
    unregisterScarSense(session);
    disposeEnv();
  }
});

test('adversarial hardening: non-finite clocks never erase or record history; cap trims the timestamp-oldest event', () => {
  const { state } = clockState();
  const s = makeSession('rt-clock');
  for (let index = 0; index < 4; index += 1) failShell(state, s, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  assert.equal(behaviorStallSummary(state, s, NaN), undefined);
  assert.equal(behaviorStallSummary(state, s, Infinity), undefined);
  assert.equal(behaviorStallSummary(state, s, -Infinity), undefined);
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  // A NaN clock still lets the scar path record failures, but never creates a behavior record.
  const nan = clockState();
  const ns = makeSession('rt-nan');
  nan.clock.now = NaN;
  for (let index = 0; index < 4; index += 1) assert.equal(failShell(nan.state, ns, SHELL_FAILS[index]).kind, 'recorded');
  assert.equal(behaviorStallSummary(nan.state, ns), undefined);
  assert.equal(nan.state.behaviors.get(ns), undefined);
  nan.clock.now = 5_000_000;
  for (let index = 0; index < 4; index += 1) failShell(nan.state, ns, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(nan.state, ns).failures, 4);
  // 16 events at base..base+15000, then a backward-clock failure at base-1000: the new entry is the oldest by timestamp and is trimmed.
  const cap = clockState();
  const cs = makeSession('rt-backward');
  const base = cap.clock.now;
  for (let index = 0; index < 16; index += 1) {
    cap.clock.now = base + index * 1000;
    failRead(cap.state, cs, `b${index}.md`);
  }
  assert.equal(behaviorStallSummary(cap.state, cs).failures, 16);
  cap.clock.now = base - 1000;
  failRead(cap.state, cs, 'backward.md');
  const loop = behaviorStallSummary(cap.state, cs);
  assert.equal(loop.failures, 16);
  assert.equal(loop.spanMs, 0);
  const events = cap.state.behaviors.get(cs).events;
  assert.equal(events.length, 16);
  assert.equal(events[0].at, base);
  assert.equal(events[15].at, base + 15_000);
  assert.equal(events.some((event) => event.at === base - 1000), false);
});

test('adversarial residual: orphan behavior events after custom TTL/maxScars are disclosed by forgive text and cleared only by all', () => {
  {
    const { state } = clockState();
    const s = makeSession('rt-forgive-default');
    for (let index = 0; index < 4; index += 1) failShell(state, s, SHELL_FAILS[index]);
    const out = executeScarTool(state, { op: 'forgive', args: { tool: 'pwsh' } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
    assert.equal(out.ok, true);
    assert.equal(out.forgiven, 4);
    assert.doesNotMatch(out.text, /残留/);
    assert.equal(behaviorStallSummary(state, s), undefined);
  }
  {
    const { state, clock } = clockState({ ttlMs: 1000 });
    const s = makeSession('rt-forgive-ttl');
    for (let index = 0; index < 4; index += 1) failShell(state, s, SHELL_FAILS[index]);
    assert.equal(behaviorStallSummary(state, s).failures, 4);
    clock.now += 1500;
    assert.deepEqual(inspectScars(state, s), []);
    const out = executeScarTool(state, { op: 'forgive', args: { tool: 'pwsh' } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
    assert.equal(out.forgiven, 0);
    assert.match(out.text, /^没有匹配的活跃疤痕。/);
    assert.match(out.text, /行为停滞便签的历史仍有残留/);
    assert.equal(behaviorStallSummary(state, s).failures, 4);
    const all = executeScarTool(state, { op: 'forgive', args: { all: true } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
    assert.equal(all.forgiven, 0);
    assert.doesNotMatch(all.text, /残留/);
    assert.equal(behaviorStallSummary(state, s), undefined);
  }
  {
    const { state } = clockState({ maxScars: 1 });
    const s = makeSession('rt-forgive-max');
    for (let index = 0; index < 5; index += 1) failShell(state, s, SHELL_FAILS[index]);
    assert.equal(inspectScars(state, s).length, 1);
    const out = executeScarTool(state, { op: 'forgive', args: { tool: 'pwsh' } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
    assert.equal(out.forgiven, 1);
    assert.match(out.text, /^已豁免 1 个疤痕。/);
    assert.match(out.text, /行为停滞便签的历史仍有残留/);
    assert.deepEqual(behaviorStallSummary(state, s), { state: 'stall', failures: 4, distinct: 4, spanMs: 0 });
    const all = executeScarTool(state, { op: 'forgive', args: { all: true } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
    assert.equal(all.forgiven, 0);
    assert.equal(behaviorStallSummary(state, s), undefined);
  }
});

test('0.16.1 behaviorCue defaults to true, accepts only booleans, and false hides only the stall summary', () => {
  assert.equal(normalizeConfig({}).behaviorCue, true);
  assert.equal(normalizeConfig({ behaviorCue: false }).behaviorCue, false);
  assert.equal(clockState().state.config.behaviorCue, true);
  for (const bad of [0, 1, 'false', 'true', null, {}, []]) {
    assert.throws(() => normalizeConfig({ behaviorCue: bad }), /behaviorCue must be boolean/);
  }
  const { state, clock } = clockState({ behaviorCue: false });
  const s = makeSession('cue-off');
  // Four distinct failures would normally trigger loop; with the cue off every summary stays silent.
  for (let index = 0; index < 4; index += 1) {
    const outcome = failShell(state, s, SHELL_FAILS[index]);
    assert.equal(outcome.kind, 'recorded');
    assert.equal(outcome.strikes, 1);
    assert.equal(behaviorStallSummary(state, s), undefined);
    assert.equal(scarSenseSummary(state, s), undefined);
    clock.now += 1_000;
  }
  // Events are still recorded (bounded, content-free) — the switch only hides the cue.
  assert.equal(state.behaviors.get(s).events.length, 4);
  // Scars still arm and still block exactly as before.
  const armedOutcome = failShell(state, s, SHELL_FAILS[0]);
  assert.equal(armedOutcome.kind, 'armed');
  assert.equal(armedOutcome.strikes, 2);
  const armed = scarSenseSummary(state, s);
  assert.equal(armed.count, 1);
  assert.equal(armed.loop, undefined);
  assert.equal('loop' in armed, false);
  assert.ok(checkBeforeTool(state, execOf(s, 'pwsh', pwsh(SHELL_FAILS[0]))));
  // Ordinary success still clears nothing; a real built-in edit still clears the whole history.
  assert.equal(okShell(state, s, 'Write-Output ok').kind, 'ignored');
  assert.equal(state.behaviors.get(s).events.length, 5);
  const edited = observeToolResult(state, execOf(s, 'edit', { file_path: 'C:\\probe\\a.md', old_string: 'a', new_string: 'b' }), { isError: false, content: [] });
  assert.equal(edited.kind, 'mutated');
  assert.equal(state.behaviors.get(s)?.events.length ?? 0, 0);
  // map discloses the switch and the effective value; the default build keeps the cue on.
  const map = executeScarTool(state, { op: 'map' }, execOf(s, 'zhao_scar', { op: 'map' }));
  assert.match(map.text, /behaviorCue=false/);
  assert.match(map.text, /behaviorCue=false presets=/);
  const on = clockState().state;
  assert.match(executeScarTool(on, { op: 'map' }, execOf(s, 'zhao_scar', { op: 'map' })).text, /behaviorCue=true presets=/);
});

test('0.16.1 behaviorCue=false reaches the immune→ENV bridge as loop silence while scar= and blocking stay intact', async () => {
  const handlers = new Map();
  const immuneCtx = {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    tools: { register() { return () => {}; } },
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const disposeImmune = applyImmune(immuneCtx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000, behaviorCue: false });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = makeSession('loop-bridge-off');
  const emit = (name, args, result) => {
    const exec = execOf(session, name, args);
    for (const handler of handlers.get('tools/result') || []) handler(exec, result);
  };
  const card = () => contexts[0].text({ session });
  try {
    for (let index = 0; index < 4; index += 1) emit('pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    assert.doesNotMatch(card(), /loop=|scar=/);
    // A second failure of one signature arms a scar: scar= is shown, loop= stays hidden.
    emit('pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    const text = card();
    assert.match(text, /^scar=blocked:pwsh\(/m);
    assert.doesNotMatch(text, /loop=/);
    // The pre-execute reflex still blocks the armed signature: a handler must
    // actually exist, return the denial decision and not forward to next().
    const armedExec = execOf(session, 'pwsh', pwsh(SHELL_FAILS[0]));
    let forwarded = false;
    const decisions = [];
    for (const handler of handlers.get('tools/pre-execute') || []) {
      decisions.push(await handler(armedExec, () => { forwarded = true; return 'next'; }));
    }
    assert.equal(decisions.length, 1);
    assert.equal(forwarded, false);
    assert.equal(decisions[0]?.kind, 'deny');
    assert.equal(decisions[0]?.info?.code, 'ZHAO_SCAR_BLOCKED');
    disposeImmune();
    assert.doesNotMatch(card(), /loop=|scar=/);
  } finally {
    disposeImmune();
    disposeEnv();
  }
});

test('0.16.1 review F1: a newer behaviorCue=false provider masks an older true provider loop in ENV', () => {
  const makeSink = () => {
    const handlers = new Map();
    const registered = [];
    const ctx = {
      on(event, handler) {
        const list = handlers.get(event) || [];
        list.push(handler);
        handlers.set(event, list);
        return () => {
          const index = list.indexOf(handler);
          if (index >= 0) list.splice(index, 1);
        };
      },
      tools: { register(tool) { registered.push(tool); return () => {}; } },
    };
    return { ctx, handlers, registered };
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const oldSink = makeSink();
  const newSink = makeSink();
  const disposeOld = applyImmune(oldSink.ctx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000 });
  const disposeNew = applyImmune(newSink.ctx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000, behaviorCue: false });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = makeSession('loop-overlap');
  const emit = (sink, command) => {
    const exec = execOf(session, 'pwsh', pwsh(command));
    for (const handler of sink.handlers.get('tools/result') || []) handler(exec, foreground(1));
  };
  const card = () => contexts[0].text({ session });
  try {
    // Older behaviorCue:true instance publishes a real loop cue.
    for (let index = 0; index < 4; index += 1) emit(oldSink, SHELL_FAILS[index]);
    assert.match(card(), /^loop=stall\(fails=4,distinct=4,span=\d+m\)$/m);
    // Newer behaviorCue:false instance records five distinct failures. It has no armed scar,
    // yet its neutral bridge summary must mask the older provider's loop.
    for (let index = 0; index < 5; index += 1) emit(newSink, SHELL_FAILS[index]);
    assert.doesNotMatch(card(), /loop=|scar=/);
    // Arming its own scar shows only scar=; loop= stays masked.
    emit(newSink, SHELL_FAILS[0]);
    assert.match(card(), /^scar=blocked:pwsh\(/m);
    assert.doesNotMatch(card(), /loop=/);
    // Forgiving everything on the newer instance returns it to the neutral summary; the old cue
    // must not resurface while the newer provider is still registered.
    const tool = newSink.registered.find((entry) => entry.name === 'zhao_scar');
    const forgiven = tool.execute({ op: 'forgive', args: { tool: 'pwsh' } }, execOf(session, 'zhao_scar', { op: 'forgive' }));
    assert.equal(forgiven.ok, true);
    assert.equal(forgiven.forgiven, 5);
    assert.doesNotMatch(forgiven.text, /行为停滞便签的历史仍有残留/);
    assert.doesNotMatch(card(), /loop=|scar=/);
    // Control: removing the newer provider reveals that the older provider's own cue is intact,
    // so the silence above is active masking by the newer provider, not removal of the old state.
    disposeNew();
    assert.match(card(), /^loop=stall\(fails=4,distinct=4,span=\d+m\)$/m);
  } finally {
    disposeNew();
    disposeOld();
    disposeEnv();
  }
});

test('0.17.0 activity gate: the cue shows only right after a counted failure and re-arms from retained history', () => {
  const { state, clock } = clockState();
  const s = makeSession('gate-unit');
  failShell(state, s, SHELL_FAILS[0]);
  failRead(state, s, 'g1.md');
  failShell(state, s, SHELL_FAILS[1]);
  failShell(state, s, SHELL_FAILS[2]);
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  assert.equal(scarSenseSummary(state, s).loop.state, 'stall');
  // A non-finite clock result is ignored entirely: it neither records nor quietens the gate.
  observeToolResult(state, execOf(s, 'read', { file_path: 'C:\\probe\\nan.md' }), toolFailure(), NaN);
  assert.equal(behaviorStallSummary(state, s).failures, 4);
  assert.equal(state.behaviors.get(s).events.length, 4);
  assert.equal(state.behaviors.get(s).settled, false);
  // Any tracked non-failure outcome quiets the public cue first; nothing is removed.
  assert.equal(okShell(state, s, 'Write-Output ok').kind, 'ignored');
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(scarSenseSummary(state, s), undefined);
  assert.equal(state.behaviors.get(s).events.length, 4);
  // A further ordinary success keeps it quiet and still removes nothing.
  const okRead = observeToolResult(state, execOf(s, 'read', { file_path: 'C:\\probe\\ok.md' }), { isError: false, content: [] });
  assert.equal(okRead.kind, 'ignored');
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(state.behaviors.get(s).events.length, 4);
  // The next counted failure resets the gate; the same ledger now shows 5 events / 5 signatures.
  assert.equal(failRead(state, s, 'g2.md').kind, 'recorded');
  assert.equal(behaviorStallSummary(state, s).failures, 5);
  assert.equal(behaviorStallSummary(state, s).distinct, 5);
  // Quiet again after an ordinary success, but forgive's raw-ledger residual disclosure still sees it.
  assert.equal(okShell(state, s, 'Write-Output ok').kind, 'ignored');
  assert.equal(behaviorStallSummary(state, s), undefined);
  const unknown = executeScarTool(state, { op: 'forgive', args: { id: 'deadbeefdeadbeef' } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
  assert.equal(unknown.forgiven, 0);
  assert.match(unknown.text, /行为停滞便签的历史仍有残留/);
  assert.equal(state.behaviors.get(s).events.length, 5);
  // A control outcome (aborted shell) is not a failure and not progress: it only quiets, ledger unchanged.
  const aborted = observeToolResult(state, execOf(s, 'pwsh', pwsh('npm run build')), foreground(1, { aborted: true }));
  assert.equal(aborted.kind, 'ignored-control');
  assert.equal(behaviorStallSummary(state, s), undefined);
  assert.equal(state.behaviors.get(s).events.length, 5);
  // Another counted failure re-arms: 5 retained + 1 new = 6 events, 6 distinct signatures.
  assert.equal(failShell(state, s, SHELL_FAILS[4]).kind, 'recorded');
  assert.equal(behaviorStallSummary(state, s).failures, 6);
  assert.equal(behaviorStallSummary(state, s).distinct, 6);
  // Recognized progress still clears ledger and gate together.
  const edited = observeToolResult(state, execOf(s, 'edit', { file_path: 'C:\\probe\\ok.md', old_string: 'a', new_string: 'b' }), { isError: false, content: [] });
  assert.equal(edited.kind, 'mutated');
  assert.equal(state.behaviors.has(s), false);
  assert.equal(behaviorStallSummary(state, s), undefined);

  // Legacy/manual record without a `settled` field behaves as active (no throw), then settles normally.
  const legacy = makeSession('gate-legacy');
  state.behaviors.set(legacy, { events: ['k1', 'k2', 'k3', 'k4'].map((key, index) => ({ at: clock.now - 4000 + index, key })) });
  assert.equal(behaviorStallSummary(state, legacy).failures, 4);
  assert.equal(okShell(state, legacy, 'Write-Output ok').kind, 'ignored');
  assert.equal(state.behaviors.get(legacy).settled, true);
  assert.equal(state.behaviors.get(legacy).events.length, 4);
  assert.equal(behaviorStallSummary(state, legacy), undefined);

  // Re-arming resets the gate but cannot conjure a cue: after the old events expire, one new
  // failure leaves only 1 live event, so the summary stays undefined until the floor is met again.
  const expired = makeSession('gate-expired');
  for (let index = 0; index < 4; index += 1) failShell(state, expired, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(state, expired).failures, 4);
  assert.equal(okShell(state, expired, 'Write-Output ok').kind, 'ignored');
  assert.equal(behaviorStallSummary(state, expired), undefined);
  clock.now += BEHAVIOR_WINDOW_MS + 1;
  assert.equal(failRead(state, expired, 'late.md').kind, 'recorded');
  assert.equal(state.behaviors.get(expired).settled, false);
  assert.equal(state.behaviors.get(expired).events.length, 1);
  assert.equal(behaviorStallSummary(state, expired), undefined);

  // An unkeyable (oversized-argument) observation is not a counted failure, yet it still quiets.
  const huge = makeSession('gate-nokey');
  for (let index = 0; index < 4; index += 1) failShell(state, huge, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(state, huge).failures, 4);
  const beforeNoKey = state.behaviors.get(huge).events.length;
  const noKey = observeToolResult(state, execOf(huge, 'read', { file_path: 'x'.repeat(40_000) }), toolFailure());
  assert.equal(noKey.kind, 'ignored');
  assert.equal(state.behaviors.get(huge).settled, true);
  assert.equal(state.behaviors.get(huge).events.length, beforeNoKey);
  assert.equal(behaviorStallSummary(state, huge), undefined);

  // A hostile hand-crafted record whose `settled` getter throws hides the cue instead of throwing.
  const hostile = makeSession('gate-hostile');
  const hostileRecord = { events: ['h1', 'h2', 'h3', 'h4'].map((key, index) => ({ at: clock.now - 4 + index, key })) };
  Object.defineProperty(hostileRecord, 'settled', { enumerable: true, get() { throw new Error('hostile getter'); } });
  state.behaviors.set(hostile, hostileRecord);
  assert.equal(behaviorStallSummary(state, hostile), undefined);
});

test('0.17.0 activity gate reaches the ENV bridge: visible after the crossing failure, quiet after the next success, re-armed by a new failure', () => {
  const handlers = new Map();
  const immuneCtx = {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    tools: { register() { return () => {}; } },
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const disposeImmune = applyImmune(immuneCtx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000 });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = makeSession('gate-bridge');
  const emit = (name, args, result) => {
    const exec = execOf(session, name, args);
    for (const handler of handlers.get('tools/result') || []) handler(exec, result);
  };
  const card = () => contexts[0].text({ session });
  try {
    for (let index = 0; index < 4; index += 1) emit('pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    assert.match(card(), /^loop=stall\(fails=4,distinct=4,span=\d+m\)$/m);
    assert.doesNotMatch(card(), /scar=/);
    // The next snapshot after any ordinary success no longer shows the stall line.
    emit('pwsh', pwsh('Write-Output ok'), foreground(0));
    assert.doesNotMatch(card(), /loop=|scar=/);
    // A new failure brings it back with the retained history included (5 events, 5 signatures).
    emit('read', { file_path: 'C:\\probe\\gate-extra.md' }, toolFailure());
    assert.match(card(), /^loop=stall\(fails=5,distinct=5,span=\d+m\)$/m);
    // A successful read quiets it again; no scar was ever armed or blocked.
    emit('read', { file_path: 'C:\\probe\\gate-ok.md' }, { isError: false, content: [] });
    assert.doesNotMatch(card(), /loop=|scar=/);
    assert.doesNotMatch(card(), /blocked|struck/);
  } finally {
    disposeImmune();
    disposeEnv();
  }
});

test('0.16.1 review F2: forgive residual disclosure still reflects hidden live events when behaviorCue is false', () => {
  const { state } = clockState({ behaviorCue: false });
  const s = makeSession('cue-off-forgive');
  for (let index = 0; index < 5; index += 1) failShell(state, s, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(state, s), undefined);
  // Unknown id: nothing forgiven, hidden history still meets the stall floor -> disclosed.
  const unknown = executeScarTool(state, { op: 'forgive', args: { id: 'deadbeefdeadbeef' } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
  assert.equal(unknown.forgiven, 0);
  assert.match(unknown.text, /行为停滞便签的历史仍有残留/);
  assert.equal(state.behaviors.get(s).events.length, 5);
  // Partial id forgiveness: one scar removed, four events from four signatures remain -> disclosed.
  const partial = executeScarTool(state, { op: 'forgive', args: { id: inspectScars(state, s)[0].id } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
  assert.equal(partial.forgiven, 1);
  assert.match(partial.text, /行为停滞便签的历史仍有残留/);
  assert.equal(state.behaviors.get(s).events.length, 4);
  // forgive all clears history and the disclosure.
  const all = executeScarTool(state, { op: 'forgive', args: { all: true } }, execOf(s, 'zhao_scar', { op: 'forgive' }));
  assert.equal(all.forgiven, 4);
  assert.doesNotMatch(all.text, /行为停滞便签的历史仍有残留/);
  assert.equal(state.behaviors.get(s)?.events.length ?? 0, 0);
  // Review F7: a hand-made state without config stays fail-open (default cue on) and does not throw.
  assert.equal(behaviorStallSummary({ behaviors: new WeakMap(), now: () => 1 }, s, 1), undefined);
});

test('0.16.1 review N1: masking a stale provider hides its whole summary, while its pre-execute reflex still blocks', async () => {
  const makeSink = () => {
    const handlers = new Map();
    const ctx = {
      on(event, handler) {
        const list = handlers.get(event) || [];
        list.push(handler);
        handlers.set(event, list);
        return () => {
          const index = list.indexOf(handler);
          if (index >= 0) list.splice(index, 1);
        };
      },
      tools: { register() { return () => {}; } },
    };
    return { ctx, handlers };
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const oldSink = makeSink();
  const newSink = makeSink();
  const disposeOld = applyImmune(oldSink.ctx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000 });
  const disposeNew = applyImmune(newSink.ctx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000, behaviorCue: false });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = makeSession('scar-overlap');
  const deliver = (sink, name, args, result) => {
    const exec = execOf(session, name, args);
    for (const handler of sink.handlers.get('tools/result') || []) handler(exec, result);
  };
  const card = () => contexts[0].text({ session });
  try {
    // Older behaviorCue:true instance arms a real scar.
    deliver(oldSink, 'pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    deliver(oldSink, 'pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    assert.match(card(), /^scar=blocked:pwsh\(/m);
    assert.doesNotMatch(card(), /loop=/);
    // Newer behaviorCue:false instance records one unrelated failure and publishes its neutral summary.
    deliver(newSink, 'read', { file_path: 'C:\\probe\\unrelated.md' }, toolFailure());
    // Known trade-off (review N1): the neutral summary masks the stale provider's whole summary,
    // including its scar= line, not just a loop= line.
    assert.doesNotMatch(card(), /loop=|scar=/);
    // The stale instance's pre-execute reflex is still armed and still denies the signature.
    const armedExec = execOf(session, 'pwsh', pwsh(SHELL_FAILS[0]));
    let forwarded = false;
    const decisions = [];
    for (const handler of oldSink.handlers.get('tools/pre-execute') || []) {
      decisions.push(await handler(armedExec, () => { forwarded = true; return 'next'; }));
    }
    assert.equal(decisions.length, 1);
    assert.equal(forwarded, false);
    assert.equal(decisions[0]?.kind, 'deny');
    assert.equal(decisions[0]?.info?.code, 'ZHAO_SCAR_BLOCKED');
    // Removing the newer provider makes the stale provider's scar= visible again.
    disposeNew();
    assert.match(card(), /^scar=blocked:pwsh\(/m);
  } finally {
    disposeNew();
    disposeOld();
    disposeEnv();
  }
});
