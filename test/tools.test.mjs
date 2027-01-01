import assert from 'node:assert/strict';
import test from 'node:test';
import { makeHarness } from './fixtures.mjs';

test('registration exposes calculator and visual memory tools without global guidance', () => {
  const harness = makeHarness();
  assert.deepEqual(harness.registered.map((item) => item.name).sort(), ['zhao_check', 'zhao_claims', 'zhao_handoff', 'zhao_mirror', 'zhao_watch']);
  for (const tool of harness.registered) {
    assert.equal(tool.host, 'bound');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(tool.output.schema.required.includes('text'), true);
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
  }
  assert.equal(harness.sections.length, 0);
  harness.dispose();
  assert.equal(harness.registered.length, 0);
  assert.equal(harness.sections.length, 0);
});

test('zhao_check works without a session, supports batches and rejects bad input', async () => {
  const harness = makeHarness();
  try {
    const check = await harness.call('zhao_check', {
      op: 'bayes:update',
      args: {
        prior: { lo: 0.4, hi: 0.4 },
        likelihood: { ifTrue: { lo: 0.8, hi: 0.8 }, ifFalse: { lo: 0.2, hi: 0.2 } },
      },
    }, {});
    assert.equal(check.ok, true);
    assert.equal(check.v.direction, 'supports');

    const inherited = await harness.call('zhao_check', { op: 'math:eval', args: { expr: '2+2' } }, {});
    assert.equal(inherited.ok, true);
    assert.equal(inherited.v.value, '4');

    const batch = await harness.call('zhao_check', {
      jobs: [
        { op: 'math:eval', args: { expr: '6*7' } },
        { op: 'nope', args: {} },
      ],
    }, {});
    assert.equal(batch.ok, false);
    assert.equal(batch.jobs, 2);
    assert.equal(batch.failed, 1);
    assert.equal(batch.results[0].v.value, '42');

    const bad = await harness.call('zhao_check', { op: 'bayes:update', args: { prior: { lo: 0.4, hi: 0.4 } } }, {});
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'ZHAO_INVALID_INPUT');
    assert.match(bad.text, /缺少字段/);

    const badOp = await harness.call('zhao_check', { op: 'not-a-check', args: {} }, {});
    assert.equal(badOp.ok, false);
    assert.match(badOp.text, /无效 op/);
  } finally {
    harness.dispose();
  }
});

test('zhao_watch exposes map, captures image blocks, watches frames and clears', async () => {
  const harness = makeHarness();
  try {
    const map = await harness.call('zhao_watch', { op: 'map' }, {});
    assert.equal(map.ok, true);
    assert.match(map.text, /zhao_watch/);
    assert.match(map.text, /不生成图片/);

    const session = {
      id: 'vision-tool-session',
      seq: 7,
      header: { agentPreset: 'zhao-yuanshen' },
      ownEvents: () => [],
    };
    const exec = { name: 'cua_run_code', agent: { id: session.id, session } };
    harness.emit('tools/result', exec, {
      isError: false,
      content: [
        { type: 'text', text: 'before/after' },
        {
          type: 'image',
          attachment: {
            attachmentId: 'att-1',
            mediaType: 'image/png',
            bytes: 2048,
            width: 1280,
            height: 720,
          },
        },
      ],
    });

    const status = await harness.call('zhao_watch', { op: 'status' }, exec);
    assert.equal(status.ok, true);
    assert.equal(status.view.count, 1);
    assert.match(status.text, /source=cua_run_code 1280x720/);

    const watch = await harness.call('zhao_watch', { op: 'watch', args: { limit: 1 } }, exec);
    assert.equal(watch.ok, true);
    assert.equal(watch.frames.length, 1);
    const blocks = harness.tool('zhao_watch').output.render({ op: 'watch', args: { limit: 1 } }, watch);
    assert.equal(blocks[0].type, 'text');
    assert.ok(blocks.some((block) => block.type === 'image' && block.attachment.attachmentId === 'att-1'));
    assert.ok(blocks.some((block) => block.type === 'text' && /frame 1\/1 age=/.test(block.text)));

    const cleared = await harness.call('zhao_watch', { op: 'clear' }, exec);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.dropped, 1);
    assert.equal((await harness.call('zhao_watch', { op: 'status' }, exec)).view.count, 0);
    const badLimit = await harness.call('zhao_watch', { op: 'watch', args: { limit: 9 } }, exec);
    assert.equal(badLimit.ok, false);
    assert.match(badLimit.text, /limit/);
    const badArgs = await harness.call('zhao_watch', { op: 'status', args: { limit: 1 } }, exec);
    assert.equal(badArgs.ok, false);
    assert.match(badArgs.text, /不接受 args 字段/);
    const noSession = await harness.call('zhao_watch', { op: 'status' }, {});
    assert.equal(noSession.ok, false);
    assert.equal(noSession.error, 'ZHAO_VISION_NO_SESSION');
  } finally {
    harness.dispose();
  }
});

test('zhao_watch auto-rehydrates absent recent frames through agent.inject', async () => {
  const harness = makeHarness();
  try {
    let messages = [];
    const session = {
      id: 'auto-vision-tool-session',
      seq: 3,
      header: { agentPreset: 'zhao-yuanshen' },
      ownEvents: () => [],
      deriveMessages: () => messages,
    };
    const injected = [];
    harness.agents.set(session.id, { id: session.id, inject: (message) => injected.push(message) });
    const exec = { name: 'cua_run_code', agent: { id: session.id, session } };
    const content = [
      {
        type: 'image',
        attachment: { attachmentId: 'auto-1', mediaType: 'image/png', bytes: 2048, width: 1280, height: 720 },
      },
    ];
    harness.emit('tools/result', exec, { isError: false, content });
    messages = [{ role: 'tool', content }];
    harness.emit('session/event', session, { type: 'step/start', time: 1000, seq: 4, data: { turn: 1, step: 1 } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(injected.length, 0, 'active image is not duplicated');

    messages = [];
    harness.emit('session/event', session, { type: 'step/start', time: 2000, seq: 5, data: { turn: 1, step: 2 } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(injected.length, 1);
    assert.equal(injected[0].role, 'user');
    assert.equal(injected[0].source.kind, 'zhao-visual');
    assert.ok(injected[0].content.some((block) => block.type === 'image' && block.attachment.attachmentId === 'auto-1'));
  } finally {
    harness.dispose();
  }
});
