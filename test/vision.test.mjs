import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VISION_DEFAULTS,
  createVisionMemory,
  extractImageAttachments,
  normalizeVisionConfig,
} from '../lib/vision.js';

function img(id, overrides = {}) {
  return {
    attachmentId: id,
    mediaType: 'image/png',
    bytes: 1200,
    width: 800,
    height: 600,
    ...overrides,
  };
}

function session(id = 'vision-session', header = {}) {
  return {
    id,
    seq: 10,
    header: { agentPreset: 'zhao-yuanshen', ...header },
    ownEvents: () => [],
  };
}

function visionExec(name, currentSession) {
  return { name, agent: { id: currentSession.id, session: currentSession } };
}

test('vision config has bounded defaults and rejects unsafe inputs', () => {
  const defaults = normalizeVisionConfig();
  assert.equal(defaults.enabled, true);
  assert.deepEqual(defaults.presets, []);
  assert.equal(defaults.includeSubagents, false);
  assert.equal(defaults.ttlMs, 300_000);
  assert.equal(defaults.maxFrames, 12);
  assert.equal(defaults.maxBytes, 24 * 1024 * 1024);
  assert.equal(defaults.maxFramesPerResult, 4);
  assert.equal(defaults.maxSessions, 32);
  assert.equal(defaults.backfillEvents, 300);
  assert.equal(defaults.autoInject, true);
  assert.equal(defaults.autoInjectFrames, 2);
  assert.equal(defaults.autoInjectCooldownMs, 30_000);
  assert.deepEqual(VISION_DEFAULTS.presets, []);
  assert.throws(() => normalizeVisionConfig({ unknown: true }), /unknown config key/);
  assert.throws(() => normalizeVisionConfig({ ttlMs: 1000 }), /ttlMs/);
  assert.throws(() => normalizeVisionConfig({ maxFrames: 0 }), /maxFrames/);
  assert.throws(() => normalizeVisionConfig({ maxBytes: 1024 }), /maxBytes/);
  assert.deepEqual(normalizeVisionConfig({ presets: [] }).presets, []);
  assert.throws(() => normalizeVisionConfig({ presets: [''] }), /presets/);
  assert.throws(() => normalizeVisionConfig({ includeSubagents: 'yes' }), /includeSubagents/);
  assert.throws(() => normalizeVisionConfig({ backfillEvents: 501 }), /backfillEvents/);
  assert.throws(() => normalizeVisionConfig({ autoInject: 'yes' }), /autoInject must be boolean/);
  assert.throws(() => normalizeVisionConfig({ autoInjectFrames: 3 }), /autoInjectFrames/);
  assert.throws(() => normalizeVisionConfig({ autoInjectCooldownMs: 600_001 }), /autoInjectCooldownMs/);
});

test('extractImageAttachments keeps valid image refs and drops junk without reading bytes', () => {
  const content = {
    content: [
      { type: 'text', text: 'not an image' },
      { type: 'image', attachment: img('a', { name: 'secret-file-name.png' }) },
      { type: 'image', attachment: { attachmentId: 'bad', mediaType: 'text/html', bytes: 1, width: 1, height: 1 } },
      { type: 'image', attachment: img('b', { coordinateSpace: { width: 1000, height: 1000 }, originalDimensions: { width: 1600, height: 1200 } }) },
      { nested: { deep: [{ type: 'image', attachment: img('c') }] } },
    ],
  };
  const found = extractImageAttachments(content, 10);
  assert.deepEqual(found.map((item) => item.attachmentId), ['a', 'b', 'c']);
  assert.equal(found[0].name, undefined);
  assert.deepEqual(found[1].coordinateSpace, { width: 1000, height: 1000 });
  assert.deepEqual(found[1].originalDimensions, { width: 1600, height: 1200 });
  assert.equal(extractImageAttachments(content, 1).length, 1);
});

test('visual reel captures image blocks, dedupes, caps frames and bytes, and expires by TTL', () => {
  let now = 1_000_000;
  const memory = createVisionMemory({
    ttlMs: 120_000,
    maxFrames: 3,
    maxBytes: 1_048_576,
    maxFramesPerResult: 2,
    presets: ['zhao-yuanshen'],
  }, { now: () => now, timer: false });
  const current = session();

  assert.equal(memory.captureToolResult(
    visionExec('cua_run_code', current),
    {
      content: [
        { type: 'image', attachment: img('a') },
        { type: 'image', attachment: img('b') },
        { type: 'image', attachment: img('c') },
      ],
    },
  ), 2);
  assert.equal(memory.captureToolResult(
    visionExec('zhao_watch', current),
    { content: [{ type: 'image', attachment: img('self') }] },
  ), 0);
  now += 1000;
  assert.equal(memory.captureUserMessage(current, { content: [{ type: 'image', attachment: img('c') }] }, now, 11), 1);
  assert.equal(memory.captureUserMessage(current, { content: [{ type: 'image', attachment: img('a') }] }, now, 12), 0);

  let status = memory.status(current, now);
  assert.equal(status.ok, true);
  assert.equal(status.view.count, 3);
  assert.match(status.text, /^reel=3f\/3/m);
  assert.match(status.text, /DSH durable attachments are not deleted/);

  now += 1000;
  assert.equal(memory.captureUserMessage(current, { content: [{ type: 'image', attachment: img('d') }] }, now, 13), 1);
  status = memory.status(current, now);
  assert.equal(status.view.frames.length, 3);
  assert.deepEqual(status.view.frames.map((frame) => frame.source), ['cua_run_code', 'user', 'user']);
  assert.equal(status.view.frames[0].bytes, 1200);

  const watch = memory.watch(current, { limit: 2 }, now);
  assert.equal(watch.ok, true);
  assert.equal(watch.frames.length, 2);
  assert.equal(watch.frames[0].attachment.attachmentId, 'c');
  assert.equal(watch.frames[1].attachment.attachmentId, 'd');
  assert.match(watch.text, /reel=3f\/3 showing=2f/);
  assert.throws(() => memory.watch(current, { limit: 7 }, now), /limit/);

  now += 120_001;
  status = memory.status(current, now);
  assert.equal(status.view.count, 0);
  assert.match(status.text, /^reel=0f\/3/m);
  memory.dispose();
  assert.equal(memory.status(current, now).error, 'ZHAO_VISION_DISPOSED');
});

test('visual reel enforces a byte budget and clear does not resurrect backfilled frames', () => {
  let now = 2_000_000;
  const memory = createVisionMemory({
    maxFrames: 10,
    maxBytes: 1_048_576,
    ttlMs: 120_000,
  }, { now: () => now, timer: false });
  const current = session('budget');
  memory.captureUserMessage(current, { content: [
    { type: 'image', attachment: img('big1', { bytes: 700_000 }) },
    { type: 'image', attachment: img('big2', { bytes: 700_000 }) },
  ] }, now, 1);
  let status = memory.status(current, now);
  assert.equal(status.view.count, 1);
  assert.equal(status.view.frames[0].bytes, 700_000);
  assert.ok(status.view.bytes <= 1_048_576);

  const events = [
    { type: 'tool/call', seq: 1, time: now - 5000, data: { callId: 'c1', name: 'cua_run_code' } },
    { type: 'tool/result', seq: 2, time: now - 4000, data: { message: { toolCallId: 'c1', content: [{ type: 'image', attachment: img('old') }] } } },
    { type: 'tool/call', seq: 3, time: now - 3000, data: { callId: 'c2', name: 'zhao_watch' } },
    { type: 'tool/result', seq: 4, time: now - 2000, data: { message: { toolCallId: 'c2', content: [{ type: 'image', attachment: img('self') }] } } },
    { type: 'user/message', seq: 5, time: now - 1000, data: { content: [{ type: 'image', attachment: img('u') }] } },
    { type: 'tool/result', seq: 6, time: now - 1_000_000, data: { message: { toolCallId: 'c1', content: [{ type: 'image', attachment: img('expired') }] } } },
  ];
  const backfilled = session('backfill');
  backfilled.ownEvents = () => events;
  status = memory.status(backfilled, now);
  assert.deepEqual(status.view.frames.map((frame) => frame.source), ['cua_run_code', 'user']);
  assert.deepEqual(status.view.frames.map((frame) => frame.seq), [2, 5]);

  const cleared = memory.clear(backfilled, now);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.dropped, 2);
  assert.match(cleared.text, /DSH durable attachments remain/);
  status = memory.status(backfilled, now);
  assert.equal(status.view.count, 0);

  memory.captureUserMessage(backfilled, { content: [{ type: 'image', attachment: img('new') }] }, now + 100, 13);
  status = memory.status(backfilled, now + 100);
  assert.deepEqual(status.view.frames.map((frame) => frame.source), ['user']);
  memory.dispose();
});

test('visual memory follows its mounting mode, filters subagents, and honors optional preset filters', () => {
  let now = 3_000_000;
  const standard = session('standard', { agentPreset: 'standard' });
  const follows = createVisionMemory({}, { now: () => now, timer: false });
  assert.equal(follows.captureUserMessage(standard, { content: [{ type: 'image', attachment: img('f') }] }, now, 1), 1);
  follows.dispose();

  const memory = createVisionMemory({ presets: ['zhao-yuanshen'] }, { now: () => now, timer: false });
  const child = session('child', { origin: 'subagent' });
  assert.equal(memory.captureUserMessage(standard, { content: [{ type: 'image', attachment: img('x') }] }, now, 1), 0);
  assert.equal(memory.captureUserMessage(child, { content: [{ type: 'image', attachment: img('y') }] }, now, 1), 0);
  assert.equal(memory.status(standard, now).error, 'ZHAO_VISION_UNTRACKED');
  assert.equal(memory.status(child, now).error, 'ZHAO_VISION_UNTRACKED');
  memory.dispose();

  const permissive = createVisionMemory({ includeSubagents: true }, { now: () => now, timer: false });
  assert.equal(permissive.captureUserMessage(child, { content: [{ type: 'image', attachment: img('y') }] }, now, 1), 1);
  assert.equal(permissive.status(child, now).view.count, 1);
  permissive.dispose();

  const disabled = createVisionMemory({ enabled: false }, { now: () => now, timer: false });
  const current = session('disabled');
  assert.equal(disabled.captureUserMessage(current, { content: [{ type: 'image', attachment: img('z') }] }, now, 1), 0);
  assert.equal(disabled.status(current, now).error, 'ZHAO_VISION_DISABLED');
  disabled.dispose();
});

test('smart rehydration injects only absent recent frames, never offloaded ones, and respects caps and cooldown', () => {
  let now = 4_000_000;
  const memory = createVisionMemory({
    autoInjectFrames: 2,
    autoInjectCooldownMs: 30_000,
    backfillEvents: 0,
  }, { now: () => now, timer: false });
  const current = session('auto-rehydrate');
  let messages = [];
  current.deriveMessages = () => messages;
  const injected = [];
  const agent = { id: current.id, inject: (message) => injected.push(message) };

  memory.captureUserMessage(current, { content: [{ type: 'image', attachment: img('a') }] }, now, 1);
  messages = [{ role: 'tool', content: [{ type: 'image', attachment: img('a') }] }];
  assert.equal(memory.autoRehydrate(current, agent, now).injected, 0);
  assert.equal(injected.length, 0);

  messages = [];
  const first = memory.autoRehydrate(current, agent, now + 1);
  assert.equal(first.injected, 1);
  assert.equal(injected.length, 1);
  assert.equal(injected[0].role, 'user');
  assert.equal(injected[0].source.kind, 'zhao-visual');
  assert.equal(injected[0].source.form, 'notice');
  assert.match(injected[0].content[0].text, /re-attached from short-term visual memory/);
  assert.deepEqual(injected[0].content[1], { type: 'image', attachment: img('a') });

  // Same frame is never auto-injected twice in one memory lifetime.
  now += 40_000;
  assert.equal(memory.autoRehydrate(current, agent, now).injected, 0);

  // A frame still carried with offloaded:true is a provider-required omission,
  // not an absent frame, so the plugin must not re-attach it automatically.
  memory.captureUserMessage(current, { content: [{ type: 'image', attachment: img('b') }] }, now, 2);
  messages = [{ role: 'tool', content: [{ type: 'image', attachment: img('b'), offloaded: true }] }];
  const offloaded = memory.autoRehydrate(current, agent, now + 40_000);
  assert.equal(offloaded.injected, 0);
  assert.equal(offloaded.reason, 'active');

  // Only the newest autoInjectFrames (2) are considered, and cooldown gates batches.
  now = 5_000_000;
  const batch = createVisionMemory({
    autoInjectFrames: 2,
    autoInjectCooldownMs: 30_000,
    backfillEvents: 0,
  }, { now: () => now, timer: false });
  const batchSession = session('auto-batch');
  let batchMessages = [];
  batchSession.deriveMessages = () => batchMessages;
  const batchInjected = [];
  const batchAgent = { id: batchSession.id, inject: (message) => batchInjected.push(message) };
  for (const id of ['a', 'b', 'c']) {
    batch.captureUserMessage(batchSession, { content: [{ type: 'image', attachment: img(id) }] }, now, 1);
  }
  const firstBatch = batch.autoRehydrate(batchSession, batchAgent, now);
  assert.equal(firstBatch.injected, 2);
  assert.deepEqual(firstBatch.frames.map((frame) => frame.attachment.attachmentId), ['b', 'c']);
  assert.deepEqual(firstBatch.frames.map((frame) => frame.source), ['user', 'user']);
  batch.captureUserMessage(batchSession, { content: [{ type: 'image', attachment: img('d') }] }, now, 4);
  assert.equal(batch.autoRehydrate(batchSession, batchAgent, now + 1000).reason, 'cooldown');
  const nextBatch = batch.autoRehydrate(batchSession, batchAgent, now + 30_001);
  assert.equal(nextBatch.injected, 1);
  assert.equal(nextBatch.frames[0].attachment.attachmentId, 'd');

  // Graceful fallbacks: no agent, no deriveMessages, or disabled auto-inject.
  assert.equal(memory.autoRehydrate(current, undefined, now).reason, 'no-agent');
  const noMessages = session('auto-no-messages');
  memory.captureUserMessage(noMessages, { content: [{ type: 'image', attachment: img('z') }] }, now, 5);
  assert.equal(memory.autoRehydrate(noMessages, agent, now).reason, 'no-messages');
  const disabledAuto = createVisionMemory({ autoInject: false }, { now: () => now, timer: false });
  const disabledSession = session('auto-disabled');
  disabledSession.deriveMessages = () => [];
  disabledAuto.captureUserMessage(disabledSession, { content: [{ type: 'image', attachment: img('x') }] }, now, 6);
  assert.equal(disabledAuto.autoRehydrate(disabledSession, agent, now).injected, 0);
  memory.dispose();
  batch.dispose();
  disabledAuto.dispose();
});
