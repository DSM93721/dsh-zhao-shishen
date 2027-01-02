import assert from 'node:assert/strict';
import test from 'node:test';
import {
  apply,
  callKeyOf,
  checkBeforeTool,
  createImmuneState,
  executeScarTool,
  forgiveScars,
  inject,
  inspectScars,
  name,
  normalizeConfig,
  observeToolResult,
  SCAR_ERROR_CODE,
  SCAR_TOOL,
} from '../lib/immune.js';

function makeSession(header = {}) {
  return {
    id: 'session-1',
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header },
  };
}

function makeExec(session, args = { file_path: 'missing.md', offset: 1, limit: 200 }, tool = 'read') {
  return {
    name: tool,
    arguments: args,
    agent: { id: 'session-1', session },
  };
}

function failure(code = 'ENOENT', message = 'ENOENT: no such file') {
  return {
    isError: true,
    error: { message, info: { name: 'FsError', code } },
    content: [],
  };
}

function success() {
  return { isError: false, content: [], value: { ok: true } };
}

function makeHarness(options = {}) {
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
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    },
  };
  const dispose = apply(ctx, options.config || {});
  const emitResult = (exec, result) => {
    for (const handler of handlers.get('tools/result') || []) handler(exec, result);
  };
  const pre = async (exec) => {
    const list = handlers.get('tools/pre-execute') || [];
    let next = async () => ({ kind: 'allow' });
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const handler = list[index];
      const downstream = next;
      next = () => handler(exec, downstream);
    }
    return next();
  };
  return { ctx, handlers, registered, dispose, emitResult, pre };
}

test('immune config is explicit, bounded, and has no hardcoded mode id', () => {
  assert.deepEqual(normalizeConfig({}), {
    enabled: true,
    presets: [],
    includeSubagents: false,
    mode: 'enforce',
    strikeThreshold: 2,
    cooldownMs: 120000,
    ttlMs: 3600000,
    maxScars: 64,
    behaviorCue: true,
  });
  assert.deepEqual(normalizeConfig({ behaviorCue: false }).behaviorCue, false);
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, []);
  for (const bad of [
    { mode: 'block' },
    { strikeThreshold: 0 },
    { strikeThreshold: 11 },
    { cooldownMs: -1 },
    { ttlMs: 999 },
    { maxScars: 0 },
    { presets: [''] },
    { includeSubagents: 'yes' },
    { enabled: 1 },
  ]) {
    assert.throws(() => normalizeConfig(bad));
  }
});

test('call keys use canonical arguments and refuse oversized fingerprints', () => {
  const left = callKeyOf({ name: 'read', arguments: { file_path: 'a.md', offset: 1, limit: 10 } });
  const right = callKeyOf({ name: 'read', arguments: { limit: 10, file_path: 'a.md', offset: 1 } });
  const different = callKeyOf({ name: 'read', arguments: { file_path: 'a.md', offset: 2, limit: 10 } });
  assert.match(left, /^[a-f0-9]{64}$/);
  assert.equal(left, right);
  assert.notEqual(left, different);
  assert.equal(callKeyOf({ name: 'read', arguments: undefined }), undefined);
  assert.equal(callKeyOf({ name: 'read', arguments: { text: 'x'.repeat(33 * 1024) } }), undefined);
});

test('two identical failures arm a scar and the next identical call is denied', () => {
  let now = 1_000_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const exec = makeExec(session);

  assert.equal(checkBeforeTool(state, exec), undefined);
  assert.equal(observeToolResult(state, exec, failure()).kind, 'recorded');
  assert.equal(checkBeforeTool(state, exec), undefined);
  assert.equal(observeToolResult(state, exec, failure()).kind, 'armed');

  const denied = checkBeforeTool(state, exec);
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.info.code, SCAR_ERROR_CODE);
  assert.match(denied.reason, /失败 2 次/);
  assert.match(denied.reason, /zhao_scar/);

  // Changed arguments are a different call and are never blocked by this scar.
  assert.equal(checkBeforeTool(state, makeExec(session, { file_path: 'other.md', offset: 1, limit: 200 })), undefined);

  // A different error code on the same exact call reinforces the same scar.
  now += 60_001;
  assert.equal(checkBeforeTool(state, exec), undefined);
  assert.equal(observeToolResult(state, exec, failure('EACCES')).kind, 'armed');
  const second = inspectScars(state, session);
  assert.equal(second.length, 1);
  assert.equal(second[0].strikes, 3);
  assert.equal(second[0].blocked, true);
});

test('success clears the scar; policy and cancellation failures do not create one', () => {
  let now = 5_000;
  const state = createImmuneState({ strikeThreshold: 1, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const exec = makeExec(session);
  for (const code of ['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'APPROVAL_REJECTED', SCAR_ERROR_CODE]) {
    assert.equal(observeToolResult(state, exec, failure(code)).kind, 'ignored-control');
  }
  assert.deepEqual(inspectScars(state, session), []);

  observeToolResult(state, exec, failure());
  assert.equal(checkBeforeTool(state, exec).kind, 'deny');
  assert.equal(observeToolResult(state, exec, success()).kind, 'cleared');
  assert.equal(checkBeforeTool(state, exec), undefined);
  assert.deepEqual(inspectScars(state, session), []);
});

test('preset and subagent filters keep the reflex scoped', () => {
  const standard = makeSession({ agentPreset: 'standard' });
  const defaultState = createImmuneState({ strikeThreshold: 1 });
  const standardExec = makeExec(standard);
  assert.equal(observeToolResult(defaultState, standardExec, failure()).kind, 'armed');
  const filtered = createImmuneState({ strikeThreshold: 1, presets: ['zhao-yuanshen'] });
  assert.equal(observeToolResult(filtered, standardExec, failure()).kind, 'ignored');
  assert.equal(checkBeforeTool(filtered, standardExec), undefined);

  const subagent = makeSession({ origin: 'subagent' });
  const subExec = makeExec(subagent);
  assert.equal(observeToolResult(defaultState, subExec, failure()).kind, 'ignored');
  const included = createImmuneState({ strikeThreshold: 1, includeSubagents: true });
  assert.equal(observeToolResult(included, subExec, failure()).kind, 'armed');
  assert.equal(checkBeforeTool(included, subExec).kind, 'deny');

  const wildcard = createImmuneState({ strikeThreshold: 1, presets: ['*'] });
  assert.equal(observeToolResult(wildcard, standardExec, failure()).kind, 'armed');
});

test('observe mode records strikes without denying or claiming a block', () => {
  const state = createImmuneState({ mode: 'observe', strikeThreshold: 2 });
  const session = makeSession();
  const exec = makeExec(session);
  observeToolResult(state, exec, failure());
  observeToolResult(state, exec, failure());
  assert.equal(checkBeforeTool(state, exec), undefined);
  const [scar] = inspectScars(state, session);
  assert.equal(scar.strikes, 2);
  assert.equal(scar.blocked, false);
  assert.equal(scar.blockedForSec, 0);
});

test('TTL and maxScars bound session memory', () => {
  let now = 10_000;
  const state = createImmuneState({
    strikeThreshold: 1,
    cooldownMs: 60_000,
    ttlMs: 5_000,
    maxScars: 2,
  }, { now: () => now });
  const session = makeSession();
  const execFor = (name) => makeExec(session, { file_path: name });
  observeToolResult(state, execFor('a.md'), failure('ENOENT', 'missing a.md'));
  now += 1;
  observeToolResult(state, execFor('b.md'), failure('ENOENT', 'missing b.md'));
  now += 1;
  observeToolResult(state, execFor('c.md'), failure('ENOENT', 'missing c.md'));
  assert.equal(inspectScars(state, session).length, 2);
  assert.ok(!inspectScars(state, session).some((scar) => scar.errorMessage.includes('a.md')));
  assert.ok(inspectScars(state, session).some((scar) => scar.errorMessage.includes('b.md')));
  assert.ok(inspectScars(state, session).some((scar) => scar.errorMessage.includes('c.md')));
  now += 5_001;
  assert.deepEqual(inspectScars(state, session), []);
  assert.equal(checkBeforeTool(state, execFor('c.md')), undefined);
});

test('the zhao_scar tool exposes status and only one explicit forgiveness selector', async () => {
  let now = 20_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000 }, { now: () => now });
  const session = makeSession();
  const exec = makeExec(session);
  const toolCallExec = { ...exec, name: SCAR_TOOL, arguments: { op: 'status' } };

  const map = executeScarTool(state, { op: 'map' }, toolCallExec);
  assert.equal(map.ok, true);
  assert.match(map.text, /op=map\|status\|forgive/);

  const empty = executeScarTool(state, { op: 'status' }, toolCallExec);
  assert.equal(empty.ok, true);
  assert.equal(empty.count, 0);
  assert.equal(empty.tracked, true);

  observeToolResult(state, exec, failure());
  observeToolResult(state, exec, failure());
  const status = executeScarTool(state, { op: 'status' }, toolCallExec);
  assert.equal(status.count, 1);
  assert.equal(status.scars[0].blocked, true);
  const id = status.scars[0].id;
  assert.match(id, /^[a-f0-9]{16}$/);

  const ambiguous = executeScarTool(state, { op: 'forgive', args: { all: true, id } }, toolCallExec);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'ZHAO_SCAR_INVALID_SELECTOR');
  const none = executeScarTool(state, { op: 'forgive', args: {} }, toolCallExec);
  assert.equal(none.error, 'ZHAO_SCAR_INVALID_SELECTOR');

  const forgiven = executeScarTool(state, { op: 'forgive', args: { id, reason: 'path fixed' } }, toolCallExec);
  assert.equal(forgiven.ok, true);
  assert.equal(forgiven.forgiven, 1);
  assert.match(forgiven.text, /path fixed/);
  assert.equal(checkBeforeTool(state, exec), undefined);
});

test('the tool is untracked outside the configured sessions and reports missing sessions', () => {
  const state = createImmuneState({ presets: ['zhao-yuanshen'] });
  const standard = makeSession({ agentPreset: 'standard' });
  const exec = makeExec(standard);
  const status = executeScarTool(state, { op: 'status' }, { ...exec, name: SCAR_TOOL });
  assert.equal(status.ok, true);
  assert.equal(status.tracked, false);
  const forgive = executeScarTool(state, { op: 'forgive', args: { all: true } }, { ...exec, name: SCAR_TOOL });
  assert.equal(forgive.ok, false);
  assert.equal(forgive.error, 'ZHAO_SCAR_NOT_TRACKED');
  const noSession = executeScarTool(state, { op: 'status' }, { name: SCAR_TOOL });
  assert.equal(noSession.ok, false);
  assert.equal(noSession.error, 'ZHAO_SCAR_NO_SESSION');
});

test('apply wires hooks and tool registration, then cleans up', async () => {
  const harness = makeHarness();
  assert.equal(name, 'zhao-immune');
  assert.deepEqual([...inject], ['tools']);
  assert.equal(harness.registered.length, 1);
  const tool = harness.registered[0];
  assert.equal(tool.name, SCAR_TOOL);
  assert.equal(tool.host, 'independent');
  assert.equal(tool.output.schema.properties.text.type, 'string');
  assert.equal(typeof tool.execute, 'function');
  assert.equal(tool.isConcurrencySafe({ op: 'status' }), true);
  assert.equal(tool.isConcurrencySafe({ op: 'forgive' }), false);

  const session = makeSession();
  const exec = makeExec(session);
  harness.emitResult(exec, failure());
  harness.emitResult(exec, failure());
  const denied = await harness.pre(exec);
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.info.code, SCAR_ERROR_CODE);

  const status = await tool.execute({ op: 'status' }, { ...exec, name: SCAR_TOOL });
  assert.equal(status.count, 1);
  const forgiven = await tool.execute({ op: 'forgive', args: { id: status.scars[0].id } }, { ...exec, name: SCAR_TOOL });
  assert.equal(forgiven.ok, true);
  assert.equal((await harness.pre(exec)).kind, 'allow');

  harness.dispose();
  assert.equal(harness.registered.length, 0);
  assert.equal((harness.handlers.get('tools/result') || []).length, 0);
  assert.equal((harness.handlers.get('tools/pre-execute') || []).length, 0);

  const disabled = makeHarness({ config: { enabled: false } });
  assert.equal(disabled.registered.length, 0);
  assert.equal((disabled.handlers.get('tools/result') || []).length, 0);
  disabled.dispose();
});

test('observe-mode apply does not install a pre-execute gate', async () => {
  const harness = makeHarness({ config: { mode: 'observe', strikeThreshold: 1 } });
  const session = makeSession();
  const exec = makeExec(session);
  harness.emitResult(exec, failure());
  assert.equal((await harness.pre(exec)).kind, 'allow');
  const status = await harness.registered[0].execute({ op: 'status' }, { ...exec, name: SCAR_TOOL });
  assert.equal(status.scars[0].blocked, false);
  harness.dispose();
});
