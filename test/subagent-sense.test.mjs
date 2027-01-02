// 0.19.0 — per-core read-only stall sense for subagents.
// Root preset default: zhao-immune.includeSubagents = 'perception'.
// A subagent session gets its own loop=stall(...) in [ENV-SUB]; it never gets
// scars, is never denied, and never sees a sibling's or the root's ledger.
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply as applyRoot } from '../lib/root.js';
import {
  apply as applyImmune,
  behaviorStallSummary,
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  inspectScars,
  normalizeConfig,
  observeToolResult,
  scarSenseSummary,
} from '../lib/immune.js';
import { registerScarSense, unregisterScarSense } from '../lib/scar-sense.js';

const PRESET = 'zhao-yuanshen';
const SHELL_FAILS = [
  'npm test -- --grep alpha',
  'npm run build',
  'npx tsc --noEmit',
  'npm run lint',
  'npm run typecheck',
  'Get-Item C:\\probe\\missing.txt -ErrorAction Stop',
];

function subSession(id = 'sub-1', extra = {}) {
  return { id, header: { agentPreset: PRESET, origin: 'subagent', delegationDepth: 1, ...extra } };
}
function rootSession(id = 'root-1') {
  return { id, header: { agentPreset: PRESET, origin: 'startup' } };
}
function execOf(session, name, args) {
  return { name, arguments: args, agent: { id: session.id, session } };
}
const pwsh = (command, extra = {}) => ({ description: 'run', command, ...extra });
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
    { presets: [PRESET], strikeThreshold: 2, cooldownMs: 60_000, ...extra },
    { now: () => clock.now },
  );
  return { state, clock };
}
function failShell(state, session, command, extra = {}) {
  return observeToolResult(state, execOf(session, 'pwsh', pwsh(command, extra)), foreground(1));
}
function okShell(state, session, command) {
  return observeToolResult(state, execOf(session, 'pwsh', pwsh(command)), foreground(0));
}

// Minimal zero-config root harness (mirrors root.test.mjs): real organ wiring.
function rootHarness(config = {}) {
  const tools = [];
  const providers = new Map();
  const listeners = new Map();
  const ctx = {
    logger: { warn: (...args) => { throw new Error(`unexpected organ warning: ${args.join(' ')}`); } },
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {
          const index = tools.indexOf(definition);
          if (index >= 0) tools.splice(index, 1);
        };
      },
    },
    systemPrompt: {
      context(provider) {
        providers.set(provider.name, provider);
        return () => providers.delete(provider.name);
      },
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event)?.delete(listener);
    },
    get() { return undefined; },
  };
  const dispose = applyRoot(ctx, { environment: { network: false }, skill: false, ...config });
  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) || [])]) listener(...args);
  };
  const toolResult = (session, name, args, result) => emit('tools/result', execOf(session, name, args), result);
  const subCard = (session) => providers.get('zhao:sub-sense').text({ session });
  const envCard = (session) => providers.get('zhao:env').text({ session });
  return { tools, providers, listeners, dispose, emit, toolResult, subCard, envCard };
}

test('0.19.0 defaults: immune standalone stays opt-in, root preset observes subagents read-only', () => {
  assert.equal(normalizeConfig({}).includeSubagents, false);
  assert.equal(normalizeConfig({ includeSubagents: 'perception' }).includeSubagents, 'perception');
  assert.throws(() => normalizeConfig({ includeSubagents: 'read-only' }), /includeSubagents/);
  const { state } = clockState({ includeSubagents: 'perception' });
  assert.equal(state.config.includeSubagents, 'perception');
  const map = executeScarTool(state, { op: 'map' }, execOf(rootSession(), 'zhao_scar', { op: 'map' }));
  assert.match(map.text, /includeSubagents=perception/);
  assert.match(map.text, /0\.19\.0 起，根预设的 zhao-immune 默认 includeSubagents='perception'/);
});

test('zero-config root: four distinct subagent shell failures surface loop= on that subagent card only', () => {
  const h = rootHarness();
  try {
    const sub = subSession('sub-a');
    const root = rootSession('root-a');
    for (let index = 0; index < 3; index += 1) {
      h.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
      assert.doesNotMatch(h.subCard(sub), /loop=|scar=/);
    }
    h.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[3]), foreground(1));
    const card = h.subCard(sub);
    assert.match(card, /^\[ENV-SUB\] role=subagent/m);
    assert.match(card, /^loop=stall\(fails=4,distinct=4,span=1m\)$/m);
    assert.doesNotMatch(card, /scar=/);
    // Root ENV and a sibling subagent do not inherit this ledger.
    assert.doesNotMatch(h.envCard(root), /loop=|scar=/);
    assert.doesNotMatch(h.subCard(subSession('sub-b')), /loop=|scar=/);
    // The subagent's own immune state has behavior events but no scar bucket.
    const zhaoScar = h.tools.find((tool) => tool.name === 'zhao_scar');
    const status = zhaoScar.execute({ op: 'status' }, execOf(sub, 'zhao_scar', { op: 'status' }));
    assert.equal(status.tracked, false);
    assert.equal(status.count, 0);
  } finally {
    h.dispose();
  }
  assert.equal(h.tools.length, 0);
  assert.equal(h.providers.size, 0);
});

test('perception mode records only behavior events: no scars, no armed outcome, never denies', () => {
  const { state } = clockState({ includeSubagents: 'perception', strikeThreshold: 1 });
  const sub = subSession('sub-ro');
  // Even with threshold 1 and mode enforce, a perception-only subagent is never armed.
  const first = failShell(state, sub, SHELL_FAILS[0]);
  assert.equal(first.kind, 'recorded');
  assert.equal(first.perceptionOnly, true);
  const second = failShell(state, sub, SHELL_FAILS[0]);
  assert.equal(second.kind, 'recorded');
  assert.equal(second.perceptionOnly, true);
  assert.deepEqual(inspectScars(state, sub), []);
  assert.equal(state.sessions.get(sub)?.size ?? 0, 0);
  assert.equal(state.sessions.has(sub), false, 'perception mode must not allocate even an empty scar bucket');
  // checkBeforeTool stays delegated: no denial even for the exact repeated call.
  const exec = execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0]));
  assert.equal(checkBeforeTool(state, exec), undefined);
  // More distinct failures reach the stall threshold; the summary has loop only.
  failShell(state, sub, SHELL_FAILS[1]);
  failShell(state, sub, SHELL_FAILS[2]);
  assert.equal(behaviorStallSummary(state, sub).failures, 4);
  const summary = scarSenseSummary(state, sub);
  assert.equal(summary.count, 0);
  assert.equal(summary.blocked, 0);
  assert.deepEqual(summary.entries, []);
  assert.deepEqual(summary.loop, { state: 'stall', failures: 4, distinct: 3, spanMs: 0 });
  // Nothing leaked into the root session, and the root still enforces normally.
  const root = rootSession('root-still-enforces');
  assert.equal(behaviorStallSummary(state, root), undefined);
  const armed = failShell(state, root, SHELL_FAILS[0]);
  assert.equal(armed.kind, 'armed');
  assert.equal(inspectScars(state, root).length, 1);
  assert.equal(checkBeforeTool(state, execOf(root, 'pwsh', pwsh(SHELL_FAILS[0])))?.kind, 'deny');
});

test('includeSubagents:false observes nothing for subagents; true keeps full blocking semantics', () => {
  {
    const { state } = clockState({ includeSubagents: false, strikeThreshold: 1 });
    const sub = subSession('sub-off');
    const outcome = failShell(state, sub, SHELL_FAILS[0]);
    assert.equal(outcome.kind, 'ignored');
    for (let index = 1; index < 4; index += 1) failShell(state, sub, SHELL_FAILS[index]);
    assert.equal(state.behaviors.get(sub), undefined);
    assert.equal(scarSenseSummary(state, sub), undefined);
    assert.equal(checkBeforeTool(state, execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0]))), undefined);
  }
  {
    const { state } = clockState({ includeSubagents: true, strikeThreshold: 1 });
    const sub = subSession('sub-full');
    const outcome = failShell(state, sub, SHELL_FAILS[0]);
    assert.equal(outcome.kind, 'armed');
    assert.equal(outcome.perceptionOnly, undefined);
    const summary = scarSenseSummary(state, sub);
    assert.equal(summary.count, 1);
    assert.equal(summary.blocked, 1);
    assert.equal(checkBeforeTool(state, execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0])))?.kind, 'deny');
  }
});

test('full mode renders scar=blocked on ENV-SUB; default perception mode never does', async () => {
  const full = rootHarness({ immune: { includeSubagents: true } });
  try {
    const sub = subSession('sub-full-card');
    full.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    full.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    assert.match(full.subCard(sub), /^scar=blocked:pwsh\(\d+s\)$/m);
    // The second identical failure armed the scar; a third call is denied by pre-execute.
    let forwarded = false;
    let decision;
    for (const listener of full.listeners.get('tools/pre-execute') || []) {
      decision = await listener(execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0])), () => { forwarded = true; return 'next'; });
    }
    assert.equal(forwarded, false);
    assert.equal(decision?.kind, 'deny');
    assert.equal(decision?.info?.code, 'ZHAO_SCAR_BLOCKED');
  } finally {
    full.dispose();
  }
  const ro = rootHarness();
  try {
    const sub = subSession('sub-ro-card');
    for (let repeat = 0; repeat < 3; repeat += 1) {
      ro.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[0]), foreground(1));
    }
    ro.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[1]), foreground(1));
    ro.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[2]), foreground(1));
    const card = ro.subCard(sub);
    assert.match(card, /^loop=stall\(fails=5,distinct=3,span=1m\)$/m);
    assert.doesNotMatch(card, /scar=|blocked:/);
    let forwarded = false;
    for (const listener of ro.listeners.get('tools/pre-execute') || []) {
      const decision = await listener(execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0])), () => { forwarded = true; return 'next'; });
      assert.ok(decision === undefined || decision === 'next');
    }
    assert.equal(forwarded, true);
  } finally {
    ro.dispose();
  }
});

test('subagent stall ledgers are private per session and never cross into root or siblings', () => {
  const h = rootHarness();
  try {
    const a = subSession('sub-a');
    const b = subSession('sub-b');
    const root = rootSession('root-iso');
    for (let index = 0; index < 4; index += 1) {
      h.toolResult(a, 'pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    }
    for (let index = 0; index < 5; index += 1) {
      h.toolResult(b, 'pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    }
    for (let index = 0; index < 6; index += 1) {
      h.toolResult(root, 'pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    }
    assert.match(h.subCard(a), /^loop=stall\(fails=4,distinct=4,span=1m\)$/m);
    assert.match(h.subCard(b), /^loop=stall\(fails=5,distinct=5,span=1m\)$/m);
    assert.match(h.envCard(root), /^loop=stall\(fails=6,distinct=6,span=1m\)$/m);
    // Failures on the root or a sibling do not change another subagent's counts.
    assert.doesNotMatch(h.subCard(a), /fails=5|fails=6/);
    assert.doesNotMatch(h.subCard(b), /fails=4|fails=6/);
    assert.doesNotMatch(h.subCard(subSession('sub-c-never-failed')), /loop=|scar=/);
  } finally {
    h.dispose();
  }
});

test('activity gate and progress clearing apply to each subagent ledger independently', () => {
  const { state, clock } = clockState({ includeSubagents: 'perception' });
  const a = subSession('sub-gate-a');
  const b = subSession('sub-gate-b');
  for (let index = 0; index < 4; index += 1) failShell(state, a, SHELL_FAILS[index]);
  for (let index = 0; index < 4; index += 1) failShell(state, b, SHELL_FAILS[index]);
  assert.equal(scarSenseSummary(state, a).loop.failures, 4);
  // Ordinary success settles only A's activity gate; B stays visible.
  okShell(state, a, 'Write-Output ok');
  assert.equal(behaviorStallSummary(state, a), undefined);
  assert.equal(scarSenseSummary(state, a), undefined);
  assert.equal(scarSenseSummary(state, b).loop.failures, 4);
  // A new counted failure on A re-opens the gate over its retained ledger.
  clock.now += 1_000;
  failShell(state, a, SHELL_FAILS[4]);
  assert.equal(scarSenseSummary(state, a).loop.failures, 5);
  // A successful built-in write clears A's history but not B's.
  const wrote = observeToolResult(
    state,
    execOf(a, 'write', { file_path: 'C:\\probe\\x.txt', content: 'x' }),
    { isError: false, content: [] },
  );
  assert.equal(wrote.kind, 'mutated');
  assert.equal(behaviorStallSummary(state, a), undefined);
  assert.equal(state.behaviors.get(a), undefined);
  assert.equal(scarSenseSummary(state, b).loop.failures, 4);
  // A recognized shell-side write clears B as well (only B is left).
  const shellWrite = observeToolResult(
    state,
    execOf(b, 'pwsh', pwsh('Set-Content C:\\probe\\b.txt hi')),
    foreground(0),
  );
  assert.equal(shellWrite.kind, 'mutated');
  assert.equal(behaviorStallSummary(state, b), undefined);
  assert.equal(state.behaviors.get(b), undefined);
});

test('behaviorCue:false hides the subagent loop cue but still records its bounded ledger', () => {
  const { state } = clockState({ includeSubagents: 'perception', behaviorCue: false });
  const sub = subSession('sub-cue-off');
  for (let index = 0; index < 4; index += 1) failShell(state, sub, SHELL_FAILS[index]);
  assert.equal(behaviorStallSummary(state, sub), undefined);
  assert.equal(scarSenseSummary(state, sub), undefined);
  assert.equal(state.behaviors.get(sub).events.length, 4);
  assert.equal(inspectScars(state, sub).length, 0);
});

test('subagent stall summary is content-free, bounded to 16 events, and never stores outputs', () => {
  const { state, clock } = clockState({ includeSubagents: 'perception' });
  const sub = subSession('sub-bounded');
  for (let index = 0; index < 24; index += 1) {
    clock.now += 1_000;
    failShell(state, sub, `npm test -- --grep TOP-SECRET-${index}`);
  }
  const events = state.behaviors.get(sub).events;
  assert.equal(events.length, 16);
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ['at', 'key']);
  const loop = scarSenseSummary(state, sub).loop;
  assert.deepEqual(loop, { state: 'stall', failures: 16, distinct: 16, spanMs: 15_000 });
  const text = JSON.stringify(scarSenseSummary(state, sub));
  assert.doesNotMatch(text, /TOP-SECRET|npm|pwsh|EXIT_/);
});

test('hostile or throwing sense providers cannot break ENV-SUB; removing them restores the cue', () => {
  const h = rootHarness();
  try {
    const sub = subSession('sub-hostile');
    for (let index = 0; index < 4; index += 1) {
      h.toolResult(sub, 'pwsh', pwsh(SHELL_FAILS[index]), foreground(1));
    }
    assert.match(h.subCard(sub), /^loop=stall\(fails=4,distinct=4,span=1m\)$/m);
    const thrower = () => { throw new Error('provider boom'); };
    const d1 = registerScarSense(sub, thrower);
    // Throwing provider is skipped; the older healthy immune provider still answers.
    assert.match(h.subCard(sub), /^loop=stall\(/m);
    d1();
    // A provider returning an object with throwing getters is newest; the card
    // still renders its own header/fb and simply drops the malformed sense lines.
    const hostile = new Proxy({}, { get() { throw new Error('getter boom'); } });
    const d2 = registerScarSense(sub, () => hostile);
    const card = h.subCard(sub);
    assert.match(card, /^\[ENV-SUB\] role=subagent/m);
    assert.doesNotMatch(card, /loop=|scar=/);
    d2();
    unregisterScarSense(sub);
    // No provider at all: still a valid card, no cue.
    assert.doesNotMatch(h.subCard(sub), /loop=|scar=/);
  } finally {
    h.dispose();
  }
});

test('subagent apply wiring: real immune organ publishes its own bridge and cleans up on disposal', async () => {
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
  const subCtx = {
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    agents: { turnBoundaryOf: () => ({ lastTurn: 7 }) },
    get() { return undefined; },
    on() { return () => {}; },
  };
  const { apply: applySubSense } = await import('../lib/sub-sense.js');
  const disposeImmune = applyImmune(immuneCtx, { presets: [PRESET], includeSubagents: 'perception' });
  const disposeSub = applySubSense(subCtx, {});
  const sub = subSession('sub-wired');
  const emitResult = (command, result) => {
    for (const handler of handlers.get('tools/result') || []) {
      handler(execOf(sub, 'pwsh', pwsh(command)), result);
    }
  };
  const card = () => contexts[0].text({ session: sub });
  try {
    emitResult(SHELL_FAILS[0], { isError: true, error: { message: 'boom', info: { name: 'E', code: 'X' } }, content: [] });
    emitResult(SHELL_FAILS[1], foreground(1));
    emitResult(SHELL_FAILS[2], { isError: true, error: { message: 'boom', info: { name: 'E', code: 'X' } }, content: [] });
    emitResult(SHELL_FAILS[3], foreground(1));
    assert.match(card(), /^turn=7(?: |$)/m);
    assert.match(card(), /^loop=stall\(fails=4,distinct=4,span=1m\)$/m);
    assert.doesNotMatch(card(), /scar=/);
    // No tools/pre-execute handler is registered by a perception-only immune instance? It is registered globally by mode enforce...
    const armedCalls = [];
    for (const handler of handlers.get('tools/pre-execute') || []) {
      let forwarded = false;
      armedCalls.push(await handler(execOf(sub, 'pwsh', pwsh(SHELL_FAILS[0])), () => { forwarded = true; return 'next'; }));
      assert.equal(forwarded, true);
    }
    assert.ok(armedCalls.every((decision) => decision === undefined || decision === 'next'));
    disposeImmune();
    assert.doesNotMatch(card(), /loop=|scar=/);
  } finally {
    disposeImmune();
    disposeSub();
  }
});
