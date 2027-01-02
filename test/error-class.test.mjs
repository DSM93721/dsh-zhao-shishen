import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTROL_ERROR_CODES,
  TELEMETRY_IGNORED_ERROR_CODES,
  errorCodeOf,
  isControlError,
  isControlErrorCode,
  isTelemetryIgnoredError,
} from '../lib/error-class.js';
import {
  createFeedbackState,
  reduceSessionEvent,
} from '../lib/env-context.js';
import {
  createState as createSubSenseState,
  reduceEvent as reduceSubSenseEvent,
} from '../lib/sub-sense.js';
import {
  createHostState,
  reduceHostEvent,
} from '../lib/metabolism-host.js';
import {
  createImmuneState,
  observeToolResult,
} from '../lib/immune.js';

test('error classification reads only structured codes and names', () => {
  assert.equal(Object.isFrozen(CONTROL_ERROR_CODES), true);
  assert.ok(CONTROL_ERROR_CODES.includes('APPROVAL_REJECTED'));
  assert.ok(CONTROL_ERROR_CODES.includes('ZHAO_SCAR_BLOCKED'));
  for (const sandboxControl of [
    'SANDBOX_UNAVAILABLE', 'SANDBOX_PREPARATION_FAILED', 'SANDBOX_INVALID_TEMP_ROOT',
    'SANDBOX_ESCALATION_REJECTED', 'SANDBOX_ESCALATION_CANCELLED', 'SANDBOX_ESCALATION_UNAVAILABLE',
  ]) {
    assert.equal(isControlErrorCode(sandboxControl), true, sandboxControl);
    assert.equal(TELEMETRY_IGNORED_ERROR_CODES.includes(sandboxControl), false, `${sandboxControl} stays visible to telemetry`);
  }
  for (const code of CONTROL_ERROR_CODES) {
    assert.equal(isControlErrorCode(code), true, code);
    assert.equal(isControlError({ error: { info: { code } } }), true, code);
  }
  assert.equal(errorCodeOf({ error: { info: { code: '  ABORTED  ' } } }), 'ABORTED');
  assert.equal(isControlError({ error: { info: { name: 'APPROVAL_REJECTED' } } }), true);
  assert.equal(isControlError({ error: { code: 'HOST_UNAVAILABLE' } }), true);
  assert.equal(isControlError({ error: 'ZHAO_SCAR_BLOCKED' }), true);
  assert.equal(isControlError({ code: 'TOOL_CONTEXT_UNAVAILABLE' }), true);

  assert.equal(errorCodeOf({ error: { info: { code: 123 } } }), undefined);
  assert.equal(errorCodeOf({ error: { message: 'boom' } }), undefined);
  assert.equal(errorCodeOf({ message: { isError: true } }), undefined);
  assert.equal(isControlError({ error: { info: { code: 'ZHAO_CHECK_FAILED' } } }), false);
  assert.equal(isControlError({ error: { message: 'APPROVAL_REJECTED' } }), false);
  // Ordinary messages are not parsed, even when they resemble a control code
  // or include a URL/path that could vary between runs.
  assert.equal(isControlError({ message: { isError: true, content: 'APPROVAL_REJECTED' } }), false);
  assert.equal(isControlError(null), false);
  assert.equal(isControlError('ABORTED'), false);
  assert.equal(isControlErrorCode(' approval_rejected '), false);

  for (const code of TELEMETRY_IGNORED_ERROR_CODES) {
    assert.equal(isTelemetryIgnoredError({ error: { code } }), true, code);
  }
  for (const code of ['UNKNOWN_TOOL', 'HOST_UNAVAILABLE', 'HOST_UNSUPPORTED', 'TOOL_CONTEXT_UNAVAILABLE']) {
    assert.equal(isControlError({ error: { code } }), true, `${code} still ignored by the immune reflex`);
    assert.equal(isTelemetryIgnoredError({ error: { code } }), false, `${code} remains a visible tool error`);
  }
  assert.equal(isControlError({ error: { code: 'EPERM' } }), false);
  assert.equal(isTelemetryIgnoredError({ error: { code: 'EPERM' } }), false);
});

test('control outcomes do not pollute ENV feedback or the web host memo', () => {
  const state = createFeedbackState();
  const call = (callId, name, args) => reduceSessionEvent(state, {
    type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) },
  });
  const result = (callId, extra) => reduceSessionEvent(state, {
    type: 'tool/result', data: { message: { toolCallId: callId, isError: true }, ...extra },
  });

  call('c1', 'pwsh', { command: 'npm test' });
  result('c1', { error: { info: { code: 'APPROVAL_REJECTED' } } });
  call('c2', 'pwsh', { command: 'npm test' });
  result('c2', { error: { info: { name: 'ABORTED' } } });
  call('c3', 'pwsh', { command: 'npm test' });
  result('c3', { error: 'ZHAO_SCAR_BLOCKED' });
  assert.equal(state.current.toolCalls, 3);
  assert.equal(state.current.toolErrors, 0);
  assert.equal(state.current.lastErrorTool, undefined);

  call('c4', 'pwsh', { command: 'npm test' });
  result('c4', { error: { code: 'EPERM', message: 'denied' } });
  assert.equal(state.current.toolErrors, 1);
  assert.equal(state.current.lastErrorTool, 'pwsh');
  call('c5', 'pwsh', { command: 'npm test' });
  result('c5', {});
  assert.equal(state.current.toolErrors, 2);
  call('c6', 'missing_tool', {});
  result('c6', { error: { name: 'UNKNOWN_TOOL', code: 'UNKNOWN_TOOL' } });
  assert.equal(state.current.toolErrors, 3);
  assert.equal(state.current.lastErrorTool, 'missing_tool');

  call('w1', 'web_fetch', { url: 'https://example.org/private?q=secret' });
  result('w1', { error: { info: { code: 'ABORTED' } }, message: { toolCallId: 'w1', isError: true, content: 'aborted' } });
  assert.equal(state.webHosts.size, 0);
  call('w2', 'web_fetch', { url: 'https://example.org/private?q=secret' });
  result('w2', { error: { code: 'ETIMEDOUT', message: 'request timed out' }, message: { toolCallId: 'w2', isError: true } });
  assert.equal(state.current.toolErrors, 4);
  assert.equal(state.webHosts.size, 1);
  assert.equal(state.webHosts.get('example.org').cls, 'timeout');
  assert.doesNotMatch(JSON.stringify([...state.webHosts]), /private|secret/);
});

test('subagent feedback and metabolism errorRate share the same control boundary', () => {
  const sub = createSubSenseState();
  reduceSubSenseEvent(sub, { type: 'turn/start' });
  reduceSubSenseEvent(sub, { type: 'tool/call', data: { callId: 'a', name: 'pwsh', arguments: '{}' } });
  reduceSubSenseEvent(sub, {
    type: 'tool/result',
    data: { message: { toolCallId: 'a', isError: true }, error: { info: { code: 'APPROVAL_UNAVAILABLE' } } },
  });
  assert.equal(sub.current.toolCalls, 1);
  assert.equal(sub.current.toolErrors, 0);
  assert.equal(sub.current.lastErrorTool, undefined);
  reduceSubSenseEvent(sub, { type: 'tool/call', data: { callId: 'b', name: 'pwsh', arguments: '{}' } });
  reduceSubSenseEvent(sub, {
    type: 'tool/result',
    data: { message: { toolCallId: 'b', isError: true }, error: { info: { code: 'ENOENT' } } },
  });
  assert.equal(sub.current.toolErrors, 1);
  assert.equal(sub.current.lastErrorTool, 'pwsh');

  reduceSubSenseEvent(sub, { type: 'tool/call', data: { callId: 'w', name: 'web_fetch', arguments: '{"url":"https://example.org/x"}' } });
  reduceSubSenseEvent(sub, {
    type: 'tool/result',
    data: { message: { toolCallId: 'w', isError: true, content: 'aborted' }, error: { code: 'ABORTED' } },
  });
  assert.equal(sub.webHosts.size, 0);
  assert.equal(sub.current.toolErrors, 1);

  const host = createHostState();
  reduceHostEvent(host, { type: 'turn/start' });
  reduceHostEvent(host, { type: 'tool/call' });
  reduceHostEvent(host, {
    type: 'tool/result',
    data: { error: { info: { code: 'APPROVAL_REJECTED' } }, message: { isError: true } },
  });
  assert.equal(host.current.toolCalls, 1);
  assert.equal(host.current.toolErrors, 0);
  reduceHostEvent(host, { type: 'tool/call' });
  reduceHostEvent(host, { type: 'tool/result', data: { error: { code: 'EIO' }, message: { isError: true } } });
  assert.equal(host.current.toolCalls, 2);
  assert.equal(host.current.toolErrors, 1);
});

test('immune shares structured control classification and ignores message lookalikes', () => {
  const immune = createImmuneState({ presets: ['zhao-yuanshen'], mode: 'observe' });
  const session = { id: 'immune-shared', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  const exec = {
    name: 'read',
    arguments: { file_path: 'missing.md' },
    agent: { id: session.id, session },
  };
  assert.equal(
    observeToolResult(immune, exec, { isError: true, error: { code: 'ABORTED' } }, 1000).kind,
    'ignored-control',
  );
  assert.equal(
    observeToolResult(immune, exec, { isError: true, error: 'ZHAO_SCAR_BLOCKED' }, 1000).kind,
    'ignored-control',
  );
  assert.equal(
    observeToolResult(immune, exec, { isError: true, error: { name: 'APPROVAL_REJECTED' } }, 1000).kind,
    'ignored-control',
  );
  // A message that merely spells a control code is not structured evidence.
  const lookalike = observeToolResult(
    immune,
    exec,
    { isError: true, error: { message: 'APPROVAL_REJECTED' } },
    1000,
  );
  assert.equal(lookalike.kind, 'recorded');
  assert.equal(lookalike.strikes, 1);
});
