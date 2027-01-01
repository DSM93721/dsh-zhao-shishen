import assert from 'node:assert/strict';
import test from 'node:test';
import { currentPreset, presetMatches, presetResolver } from '../lib/preset.js';
import { runMirror } from '../lib/mirror.js';
import { createImmuneState, observeToolResult } from '../lib/immune.js';
import { createVisionMemory } from '../lib/vision.js';

function registryContext(presetForSession) {
  return {
    get(key) {
      return key === 'agentPresets' ? { presetForSession } : undefined;
    },
  };
}

test('currentPreset prefers the recorded selection over the creation header', () => {
  const session = { header: { agentPreset: 'weiyang', origin: 'user' } };
  const ctx = registryContext(() => 'zhao-yuanshen');
  assert.equal(currentPreset(ctx, session), 'zhao-yuanshen');
  assert.equal(presetMatches(session, ['zhao-yuanshen'], presetResolver(ctx)), true);
  // Without a resolver, the old header-only behavior remains for isolated callers.
  assert.equal(presetMatches(session, ['zhao-yuanshen']), false);
  assert.equal(presetMatches(session, ['*']), true);
  // The tool plugin owns no mode: an empty/omitted filter follows the mounting mode.
  assert.equal(presetMatches(session, []), true);
  assert.equal(presetMatches(session, undefined), true);
});

test('currentPreset falls back to the header when the registry has no selection', () => {
  const session = { header: { agentPreset: 'weiyang' } };
  assert.equal(currentPreset(registryContext(() => null), session), 'weiyang');
  assert.equal(currentPreset(registryContext(() => { throw new Error('unavailable'); }), session), 'weiyang');
  assert.equal(currentPreset(undefined, { header: { agentPreset: 'zhao-yuanshen' } }), 'zhao-yuanshen');
  assert.equal(currentPreset(undefined, {}), undefined);
});

test('mirror now reports the current preset, not the creation header', async () => {
  const session = { header: { agentPreset: 'weiyang', origin: 'user' } };
  const result = await runMirror({ op: 'now' }, {
    session,
    preset: 'zhao-yuanshen',
    nowMs: Date.parse('2027-01-01T02:30:00.000Z'),
  });
  assert.equal(result.ok, true);
  assert.match(result.text, /当前 preset：zhao/);
  assert.doesNotMatch(result.text, /当前 preset：weiyang/);
  assert.equal(result.facts.preset, 'zhao-yuanshen');
});

test('mirror accepts a resolver for switching sessions', async () => {
  const session = { header: { agentPreset: 'weiyang', origin: 'user' } };
  const result = await runMirror({ op: 'now' }, {
    session,
    resolvePreset: () => 'zhao-yuanshen',
    nowMs: Date.parse('2027-01-01T02:30:00.000Z'),
  });
  assert.equal(result.facts.preset, 'zhao-yuanshen');
});

test('immune tracking follows the selected preset, not the creation header', () => {
  const session = { id: 'immune-switch', header: { agentPreset: 'weiyang', origin: 'startup' } };
  const exec = {
    name: 'read',
    arguments: { file_path: 'missing.md' },
    agent: { id: session.id, session },
  };
  const failure = {
    isError: true,
    error: { message: 'missing', info: { name: 'FsError', code: 'ENOENT' } },
    content: [],
  };
  const state = createImmuneState({}, { resolvePreset: () => 'zhao-yuanshen' });
  assert.equal(observeToolResult(state, exec, failure).kind, 'recorded');
  assert.equal(observeToolResult(state, exec, failure).kind, 'armed');
});

test('vision tracking follows the selected preset, not the creation header', () => {
  const vision = createVisionMemory({}, { resolvePreset: () => 'zhao-yuanshen' });
  const session = { id: 'vision-switch', header: { agentPreset: 'weiyang' } };
  assert.equal(vision.tracked(session), true);
  vision.dispose();
});
