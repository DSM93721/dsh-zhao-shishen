import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apply, name, normalizeConfig } from '../lib/sub-sense.js';

function harness(config = {}) {
  const contexts = [];
  const handlers = [];
  const ctx = {
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {
          const index = contexts.indexOf(definition);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
    agents: { turnBoundaryOf: () => ({ lastTurn: 3 }) },
    get(service) {
      if (service === 'tokenMeter') {
        return { contextPressure: () => ({ contextWindow: 1_000_000, projectedTokens: 120_000 }) };
      }
      return undefined;
    },
    on(event, handler) {
      if (event === 'session/event') {
        handlers.push(handler);
        return () => {
          const index = handlers.indexOf(handler);
          if (index >= 0) handlers.splice(index, 1);
        };
      }
      return () => {};
    },
  };
  const dispose = apply(ctx, config);
  return {
    contexts,
    dispose,
    emit(session, event) { for (const handler of handlers) handler(session, event); },
  };
}

const subagent = (preset = 'zhao-yuanshen') => ({
  id: 'sub-1',
  header: { agentPreset: preset, origin: 'subagent', delegationDepth: 1 },
});

test('plugin emits ENV-SUB only for matching subagents and keeps its own web memo', () => {
  const h = harness();
  assert.equal(name, 'zhao-sub-sense');
  const session = subagent();
  h.emit(session, { type: 'tool/call', data: { callId: 'w1', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://www.google.com/search?q=secret' }) } });
  h.emit(session, { type: 'tool/result', data: { message: { toolCallId: 'w1', isError: true, content: 'request timed out' } } });
  const text = h.contexts[0].text({ session });
  assert.match(text, /^\[ENV-SUB\] role=subagent/m);
  assert.match(text, /turn=3/);
  assert.match(text, /ctx=10-20%/);
  assert.match(text, /fb=cur:toolCalls=1 toolErr=1\(last=web_fetch\)/);
  assert.match(text, /web=google\.com:timeout/);
  assert.doesNotMatch(text, /preset=|route=|goal=|plan=|jobs=|team=|sub=|secret/);
  const root = { id: 'root', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  assert.equal(h.contexts[0].text({ session: root }), '');
  assert.match(h.contexts[0].text({ session: subagent('standard') }), /^\[ENV-SUB\] role=subagent/m);
  const filtered = harness({ presets: ['zhao-yuanshen'] });
  assert.equal(filtered.contexts[0].text({ session: subagent('standard') }), '');
  h.dispose();
  assert.equal(h.contexts.length, 0);
  filtered.dispose();
});

test('plugin runs independently of the Yuanshen package', (t) => {
  const previous = process.env.DSH_ZHAO_YUANSHEN_DIR;
  process.env.DSH_ZHAO_YUANSHEN_DIR = path.join(os.tmpdir(), 'zhao-sub-sense-missing-yuanshen');
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ZHAO_YUANSHEN_DIR;
    else process.env.DSH_ZHAO_YUANSHEN_DIR = previous;
  });
  const h = harness();
  assert.match(h.contexts[0].text({ session: subagent() }), /^\[ENV-SUB\] role=subagent/m);
  h.dispose();
  const source = fs.readFileSync(new URL('../lib/sub-sense.js', import.meta.url), 'utf8');
  for (const forbidden of ['@dsm93721/dsh-zhao-agent', 'yuanshen.json', 'ZHAO_IDENTITY_INVALID', 'verifyYuanshenIdentity']) {
    assert.equal(source.includes(forbidden), false, `must not depend on ${forbidden}`);
  }
});

test('plugin config is bounded and explicit', () => {
  assert.equal(normalizeConfig({}).enabled, true);
  assert.deepEqual(normalizeConfig({}).presets, []);
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, []);
  assert.deepEqual(normalizeConfig({ presets: ['*'] }).presets, ['*']);
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled must be boolean/);
  assert.throws(() => normalizeConfig({ presets: [''] }), /presets must be an array/);
  assert.throws(() => normalizeConfig({ maxChars: 10 }), /maxChars must be 200\.\.1600/);
  assert.throws(() => normalizeConfig({ nope: 1 }), /unknown config key/);
});
