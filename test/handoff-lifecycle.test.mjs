import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/index.js';
import { createHandoffBoard } from '../lib/handoff.js';

// 0.12.0 collaboration follow-ups:
//   - host lifecycle annotation `ended=<stopReason>` on receipts that still
//     self-report working/blocked after DSH reported the child run settled;
//   - the caller's own overlap count says how many hits are hidden peers;
//   - a non-root member with a `user` session header can no longer fall back
//     to the display name `lead`.

function makeTree(options = {}) {
  const clock = { t: 1_000_000 };
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const a = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const b = { id: 'child-b', session: { id: 'child-b', header: { origin: 'subagent', delegationDepth: 1 } } };
  const roots = new Map([[root, root], [a, root], [b, root]]);
  const names = new Map([
    [root, { self: 'lead' }],
    [a, { self: 'lead/worker-a', parent: 'lead' }],
    [b, { self: 'lead/worker-b', parent: 'lead' }],
  ]);
  const agents = new Map([['root-1', root], ['child-a', a], ['child-b', b]]);
  const ctx = {
    get(name) {
      if (name === 'subagents') return { rootOf: (agent) => roots.get(agent) ?? agent, namesOf: (agent) => names.get(agent) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const board = createHandoffBoard({ ctx, now: () => clock.t, ...options });
  return { board, clock, ctx, root, a, b };
}

function runEnd(id, stopReason, extra = {}) {
  return { runId: `run-${id}`, provider: 'local', parentSessionId: 'root-1', id, local: true, stopReason, ...extra };
}

test('subagent/end annotates only working/blocked receipts of that member; done/failed and the lead stay untouched', () => {
  const { board, root, a } = makeTree();
  assert.equal(board.execute({ op: 'post', args: { id: 'w', state: 'working', summary: 'still claims working', verify: 'unknown' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'b', state: 'blocked', summary: 'waits for fixture', verify: 'unknown' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'd', state: 'done', summary: 'finished work', verify: 'pass' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'f', state: 'failed', summary: 'gave up', verify: 'unknown' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'leadw', state: 'working', summary: 'lead broadcast' } }, root).ok, true);

  // The ids do not match any receipt id: the marker is keyed by member id, not receipt id.
  assert.equal(board.noteRunEnded(runEnd('child-b', 'completed')), 0, 'another member id marks nothing');
  assert.equal(board.noteRunEnded(runEnd('root-1', 'completed')), 0, 'the tree root is never a settled child');
  assert.doesNotMatch(board.render(root.session), /ended=/);

  assert.equal(board.noteRunEnded(runEnd('child-a', 'completed')), 2, 'only working and blocked receipts are annotated');

  const card = board.render(root.session);
  assert.ok(card.length <= 640);
  assert.match(card, /count=5 members=2 working=2 done=1 blocked=1 failed=1;/);
  assert.ok(card.includes('w[working/lead/worker-a] "still claims working" verify=unknown ended=completed'), card);
  assert.ok(card.includes('b[blocked/lead/worker-a] "waits for fixture" verify=unknown ended=completed'), card);
  assert.ok(card.includes('d[done/lead/worker-a] "finished work" verify=pass'), card);
  assert.ok(card.includes('f[failed/lead/worker-a] "gave up" verify=unknown'), card);
  assert.ok(card.includes('leadw[working/lead] "lead broadcast"'), card);
  assert.doesNotMatch(card, /(?:^|; )(?:d\[done|f\[failed|leadw\[working)[^;]*ended=/, 'done, failed and lead entries carry no ended marker');

  const status = board.execute({ op: 'status' }, root);
  const byId = new Map(status.entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('w').ended, 'completed');
  assert.equal(byId.get('w').state, 'working', 'the self-reported state is not rewritten');
  assert.equal(byId.get('w').summary, 'still claims working');
  assert.equal(byId.get('w').verify, 'unknown');
  assert.equal(byId.get('b').ended, 'completed');
  assert.equal(byId.get('d').ended, undefined);
  assert.equal(Object.hasOwn(byId.get('d'), 'ended'), false);
  assert.equal(Object.hasOwn(byId.get('f'), 'ended'), false);
  assert.equal(Object.hasOwn(byId.get('leadw'), 'ended'), false);
  assert.match(status.text, /- w\[working\/lead\/worker-a\] "still claims working" verify=unknown ended=completed/);
  assert.match(status.text, /- b\[blocked\/lead\/worker-a\] "waits for fixture" verify=unknown ended=completed/);
  assert.doesNotMatch(status.text, /- d\[done[^\n]*ended=|leadw\[working[^\n]*ended=/);
});

test('every documented stopReason is shown; malformed or unknown reasons are ignored and never overwrite a valid marker', () => {
  const { board, root, a } = makeTree();
  for (const bad of [null, undefined, 7, 'completed', {}, { id: '' }, { id: 'child-a' }, { id: 'child-a', stopReason: 'exploded' }, { id: 'child-a', stopReason: 42 }]) {
    assert.equal(board.noteRunEnded(bad), 0);
  }
  assert.equal(board.noteRunStarted(null), 0);
  assert.equal(board.noteRunStarted({ id: 42 }), 0);

  for (const reason of ['completed', 'aborted', 'error', 'max-tokens', 'refusal']) {
    assert.equal(board.execute({ op: 'post', args: { id: 'w', state: 'working', summary: `run ${reason}` } }, a).ok, true);
    assert.doesNotMatch(board.render(root.session), /ended=/, 'a fresh post clears any earlier marker');
    assert.equal(board.noteRunEnded(runEnd('child-a', reason)), 1);
    assert.match(board.render(root.session), new RegExp(`ended=${reason}(?: overlap|;|$)`));
    assert.equal(board.noteRunEnded(runEnd('child-a', 'exploded')), 0);
    assert.match(board.render(root.session), new RegExp(`ended=${reason}(?: overlap|;|$)`), 'an invalid reason leaves the valid marker unchanged');
    assert.equal(board.execute({ op: 'status', args: { id: 'w' } }, root).entries[0].ended, reason);
  }
});

test('a new post or subagent/start clears ended; only id/state/summary on done keeps merged fields and drops the marker', () => {
  const { board, root, a } = makeTree();
  const first = board.execute({
    op: 'post',
    args: { id: 'w1', state: 'working', summary: 'v1', task: 'T-1', files: ['src/a.js'], verify: 'unknown', next: 'write tests' },
  }, a);
  assert.equal(first.ok, true);
  assert.equal(board.noteRunEnded(runEnd('child-a', 'max-tokens')), 1);
  assert.match(board.render(root.session), /w1\[working\/lead\/worker-a\] "v1" verify=unknown ended=max-tokens/);

  assert.equal(board.noteRunStarted({ id: 'child-other' }), 0);
  assert.equal(board.noteRunStarted({ id: 'child-a' }), 1, 'subagent/start clears the marker for that member');
  assert.doesNotMatch(board.render(root.session), /ended=/);
  assert.equal(board.noteRunStarted({ id: 'child-a' }), 0, 'nothing left to clear');

  // The run settles again; the member's next post is the common id/state/summary-only done update.
  assert.equal(board.noteRunEnded(runEnd('child-a', 'aborted')), 1);
  assert.match(board.render(root.session), /ended=aborted/);
  const done = board.execute({ op: 'post', args: { id: 'w1', state: 'done', summary: 'v2 done' } }, a);
  assert.equal(done.ok, true);
  assert.equal(Object.hasOwn(done.entry, 'ended'), false);
  assert.equal(done.entry.state, 'done');
  assert.equal(done.entry.task, 'T-1');
  assert.deepEqual(done.entry.files, ['src/a.js']);
  assert.equal(done.entry.verify, 'unknown');
  assert.equal(done.entry.next, 'write tests');
  assert.doesNotMatch(board.render(root.session), /ended=/);
  const listed = board.execute({ op: 'status', args: { id: 'w1' } }, root);
  assert.equal(Object.hasOwn(listed.entries[0], 'ended'), false);
  assert.equal(listed.entries[0].task, 'T-1');

  // The marker is internal to the live receipt and never appears as a raw field in structured output.
  assert.equal(board.noteRunEnded(runEnd('child-a', 'completed')), 0, 'a terminal done receipt is not annotated');
  assert.equal(JSON.stringify(board.execute({ op: 'status' }, root)).includes('"ended"'), false);

  // With several live receipts for one member, post only updates that receipt;
  // the others keep their marker until the next subagent/start clears them all.
  assert.equal(board.execute({ op: 'post', args: { id: 'w2', state: 'working', summary: 'second live receipt' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'w1', state: 'blocked', summary: 'first still blocked' } }, a).ok, true);
  assert.equal(board.noteRunEnded(runEnd('child-a', 'refusal')), 2);
  let multi = board.render(root.session);
  assert.match(multi, /w1\[blocked[^\n;]*ended=refusal/);
  assert.match(multi, /w2\[working[^\n;]*ended=refusal/);
  const renewed = board.execute({ op: 'post', args: { id: 'w1', state: 'done', summary: 'w1 settled itself' } }, a);
  assert.equal(renewed.ok, true);
  assert.equal(Object.hasOwn(renewed.entry, 'ended'), false);
  multi = board.render(root.session);
  assert.match(multi, /w2\[working[^\n;]*ended=refusal/, 'another live receipt keeps its marker after post updated w1');
  assert.doesNotMatch(multi, /w1\[done[^\n;]*ended=/, 'only the receipt updated by post drops its marker');
  assert.equal(board.noteRunStarted({ id: 'child-a' }), 1, 'start clears the remaining marked receipt of that member');
  assert.doesNotMatch(board.render(root.session), /ended=/);
  const remaining = board.execute({ op: 'status', args: { id: 'w2' } }, root).entries[0];
  assert.equal(remaining.state, 'working');
  assert.equal(Object.hasOwn(remaining, 'ended'), false);
});

test('lifecycle markers respect visibility: a hidden peer ended marker never reaches a non-root member; the owner still sees its own', () => {
  const { board, root, a, b } = makeTree();
  assert.equal(board.execute({ op: 'post', args: { id: 'a-job', state: 'working', summary: 'alpha private work' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'b-job', state: 'working', summary: 'bravo private work' } }, b).ok, true);
  assert.equal(board.noteRunEnded(runEnd('child-b', 'completed')), 1);

  const rootCard = board.render(root.session);
  assert.match(rootCard, /b-job\[working\/lead\/worker-b\] "bravo private work" ended=completed/);
  assert.doesNotMatch(rootCard, /a-job[^\n]*ended=/);

  const cardA = board.render(a.session);
  assert.match(cardA, /a-job\[working\/lead\/worker-a\] "alpha private work"/);
  assert.doesNotMatch(cardA, /bravo|worker-b|ended=/);
  const statusA = board.execute({ op: 'status' }, a);
  assert.equal(statusA.count, 1);
  assert.equal(JSON.stringify(statusA).includes('ended'), false);
  assert.equal(JSON.stringify(statusA).includes('worker-b'), false);

  const cardB = board.render(b.session);
  assert.match(cardB, /b-job\[working\/lead\/worker-b\] "bravo private work" ended=completed/, 'the owner sees the host fact about its own still-open receipt');
  assert.equal(board.execute({ op: 'status', args: { id: 'b-job' } }, b).entries[0].ended, 'completed');

  const open = makeTree({ visibility: 'all' });
  assert.equal(open.board.execute({ op: 'post', args: { id: 'b-job', state: 'working', summary: 'bravo private work' } }, open.b).ok, true);
  assert.equal(open.board.noteRunEnded(runEnd('child-b', 'error')), 1);
  assert.match(open.board.render(open.a.session), /b-job\[working\/lead\/worker-b\] "bravo private work" ended=error/);
});

test('the caller own overlap count names its hidden-peer share; the lead entries and all-visible mode carry no hidden breakdown', () => {
  const { board, root, a, b } = makeTree();
  assert.equal(board.execute({ op: 'post', args: { id: 'plan', state: 'working', summary: 'plan', files: ['shared/core.ts', 'root-only.md'] } }, root).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'b-hidden', state: 'working', summary: 'hidden peer text', files: ['shared/core.ts'] } }, b).ok, true);
  const mine = board.execute({ op: 'post', args: { id: 'mine', state: 'working', summary: 'mine', files: ['shared/core.ts'] } }, a);
  assert.equal(mine.ok, true);
  assert.equal(mine.entry.overlap, 2);
  assert.equal(mine.entry.overlapHidden, 1);
  assert.equal(mine.hiddenOverlapCount, 1);
  assert.deepEqual(mine.overlaps.map((item) => item.id), ['plan'], 'only the visible lead hit is itemized');
  assert.match(mine.text, /另有 1 条当前不可见/);
  assert.doesNotMatch(mine.text, /b-hidden|worker-b|hidden peer text/);

  assert.match(board.render(a.session), /mine\[working\/lead\/worker-a\] "mine" overlap=2\(hidden=1\)/);
  // The lead's own receipt is visible to a and its total includes hidden peers, but it never gets the hidden split.
  assert.match(board.render(a.session), /plan\[working\/lead\] "plan" overlap=2(?=;|$)/);
  assert.doesNotMatch(board.render(a.session), /plan\[working\/lead\][^\n;]*overlap=2\(hidden=/);
  assert.doesNotMatch(board.render(a.session), /b-hidden|worker-b|hidden peer text/);

  const statusA = board.execute({ op: 'status' }, a);
  const aById = new Map(statusA.entries.map((entry) => [entry.id, entry]));
  assert.deepEqual(statusA.entries.map((entry) => entry.id), ['mine', 'plan']);
  assert.equal(aById.get('mine').overlap, 2);
  assert.equal(aById.get('mine').overlapHidden, 1);
  assert.equal(aById.get('plan').overlap, 2);
  assert.equal(Object.hasOwn(aById.get('plan'), 'overlapHidden'), false);
  assert.match(statusA.text, /- mine\[working\/lead\/worker-a\] "mine" files=1\[shared\/core.ts\] overlap=2\(hidden=1\)/);
  assert.match(statusA.text, /- plan\[working\/lead\] "plan" files=2\[shared\/core.ts, root-only.md\] overlap=2(?=\n|$)/);
  assert.equal(JSON.stringify(statusA).includes('b-hidden'), false);
  assert.equal(JSON.stringify(statusA).includes('hidden peer text'), false);

  // The lead sees every entry plainly: no overlapHidden on its own row or on the members' rows.
  const rootCard = board.render(root.session);
  assert.doesNotMatch(rootCard, /\(hidden=/);
  const statusRoot = board.execute({ op: 'status' }, root);
  for (const entry of statusRoot.entries) assert.equal(Object.hasOwn(entry, 'overlapHidden'), false);
  assert.equal(statusRoot.entries.find((entry) => entry.id === 'mine').overlap, 2);

  // With visibility all there are no hidden peers, so no breakdown appears as "hidden".
  const open = makeTree({ visibility: 'all' });
  assert.equal(open.board.execute({ op: 'post', args: { id: 'plan', state: 'working', summary: 'plan', files: ['shared/core.ts'] } }, open.root).ok, true);
  assert.equal(open.board.execute({ op: 'post', args: { id: 'b-open', state: 'working', summary: 'bravo', files: ['shared/core.ts'] } }, open.b).ok, true);
  const openMine = open.board.execute({ op: 'post', args: { id: 'mine', state: 'working', summary: 'mine', files: ['shared/core.ts'] } }, open.a);
  assert.equal(openMine.entry.overlap, 2);
  assert.equal(Object.hasOwn(openMine.entry, 'overlapHidden'), false);
  assert.doesNotMatch(open.board.render(open.a.session), /\(hidden=/);
  assert.doesNotMatch(open.board.execute({ op: 'status' }, open.a).text, /\(hidden=/);
});

test('a member with no visible overlap but one hidden peer gets overlap=1(hidden=1), while a visible-only hit stays plain overlap=1', () => {
  const hiddenOnly = makeTree();
  assert.equal(hiddenOnly.board.execute({ op: 'post', args: { id: 'secret-plan', state: 'working', summary: 'hidden plan text', files: ['secret/roadmap.md'] } }, hiddenOnly.b).ok, true);
  const posted = hiddenOnly.board.execute({ op: 'post', args: { id: 'mine', state: 'working', summary: 'my work', files: ['secret/roadmap.md'] } }, hiddenOnly.a);
  assert.equal(posted.entry.overlap, 1);
  assert.equal(posted.entry.overlapHidden, 1);
  assert.deepEqual(posted.overlaps, []);
  assert.match(hiddenOnly.board.render(hiddenOnly.a.session), /mine\[working\/lead\/worker-a\] "my work" overlap=1\(hidden=1\)/);
  assert.doesNotMatch(hiddenOnly.board.render(hiddenOnly.a.session), /secret-plan|worker-b|secret\/roadmap/);
  assert.match(hiddenOnly.board.render(hiddenOnly.root.session), /mine\[working\/lead\/worker-a\] "my work" overlap=1(?=;|$)/);
  assert.match(hiddenOnly.board.render(hiddenOnly.root.session), /secret-plan\[working\/lead\/worker-b\] "hidden plan text" overlap=1(?=;|$)/);
  assert.doesNotMatch(hiddenOnly.board.render(hiddenOnly.root.session), /\(hidden=/);

  const visibleOnly = makeTree();
  assert.equal(visibleOnly.board.execute({ op: 'post', args: { id: 'plan', state: 'working', summary: 'plan', files: ['src/app.js'] } }, visibleOnly.root).ok, true);
  const plain = visibleOnly.board.execute({ op: 'post', args: { id: 'mine', state: 'working', summary: 'my work', files: ['src/app.js'] } }, visibleOnly.a);
  assert.equal(plain.entry.overlap, 1);
  assert.equal(Object.hasOwn(plain.entry, 'overlapHidden'), false);
  assert.deepEqual(plain.overlaps.map((item) => item.id), ['plan']);
  assert.match(visibleOnly.board.render(visibleOnly.a.session), /mine\[working\/lead\/worker-a\] "my work" overlap=1(?=;|$)/);
  assert.doesNotMatch(visibleOnly.board.render(visibleOnly.a.session), /hidden=/);
});

test('ended markers and hidden-overlap annotations stay bounded, single-line and well-formed under tight budgets', () => {
  const roomy = makeTree({ maxChars: 200 });
  const longSummary = `生命周期标记预算测试🙂${'协'.repeat(80)}`;
  assert.equal(roomy.board.execute({ op: 'post', args: { id: 'w', state: 'working', summary: longSummary, verify: 'unknown' } }, roomy.a).ok, true);
  assert.equal(roomy.board.noteRunEnded(runEnd('child-a', 'completed')), 1);
  const card = roomy.board.render(roomy.root.session);
  assert.ok(card.length <= 200, `card length ${card.length}`);
  assert.equal(card.split('\n').length, 1);
  assert.equal(card.isWellFormed(), true);
  assert.ok(card.includes('ended=completed'), card);

  const tight = makeTree({ maxChars: 120 });
  assert.equal(tight.board.execute({ op: 'post', args: { id: 'w', state: 'working', summary: longSummary, verify: 'unknown', files: ['src/a.js'] } }, tight.a).ok, true);
  assert.equal(tight.board.execute({ op: 'post', args: { id: 'b', state: 'working', summary: longSummary, files: ['src/a.js'] } }, tight.b).ok, true);
  assert.equal(tight.board.noteRunEnded(runEnd('child-a', 'completed')), 1);
  for (const viewer of [tight.root, tight.a]) {
    const line = tight.board.render(viewer.session);
    assert.ok(line.length <= 120, `tight card length ${line.length}`);
    assert.equal(line.split('\n').length, 1);
    assert.equal(line.isWellFormed(), true);
    assert.ok(line.startsWith('[HANDOFF]'));
  }
});

test('tool-zhao subscribes to subagent/start and subagent/end, applies them to the live board, swallows malformed events and unsubscribes on dispose', () => {
  const registered = [];
  const contexts = [];
  const handlers = new Map();
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const childA = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const agents = new Map([['root-1', root], ['child-a', childA]]);
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => { const index = registered.indexOf(definition); if (index >= 0) registered.splice(index, 1); };
      },
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => { if (handlers.get(event) === handler) handlers.delete(event); };
    },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => { const index = contexts.indexOf(definition); if (index >= 0) contexts.splice(index, 1); };
      },
    },
    get(name) {
      if (name === 'agents') return { get: (id) => agents.get(id) };
      if (name === 'subagents') return { rootOf: () => root, namesOf: (agent) => ({ self: agent === root ? 'lead' : 'lead/worker-a' }) };
      return undefined;
    },
  };
  const dispose = apply(ctx, {});
  try {
    for (const event of ['tools/result', 'session/event', 'session/disposed', 'subagent/start', 'subagent/end']) assert.equal(typeof handlers.get(event), 'function', `${event} listener registered`);
    const tool = registered.find((item) => item.name === 'zhao_handoff');
    const card = contexts.find((item) => item.name === 'zhao:handoff');
    assert.ok(tool);
    assert.ok(card);
    const posted = tool.execute({ op: 'post', args: { id: 'w', state: 'working', summary: 'claims working', task: 'T', files: ['src/a.js'], verify: 'unknown', next: 'finish' } }, { agent: childA });
    assert.equal(posted.ok, true);
    assert.equal(typeof handlers.get('subagent/end'), 'function');

    handlers.get('subagent/end')({ runId: 'run-1', provider: 'local', parentSessionId: 'root-1', id: 'child-a', local: true, stopReason: 'aborted' });
    assert.match(card.text({ session: root.session }), /w\[working\/lead\/worker-a\] "claims working" verify=unknown ended=aborted/);
    const afterEnd = tool.execute({ op: 'status' }, { agent: root });
    assert.equal(afterEnd.entries[0].ended, 'aborted');
    assert.equal(afterEnd.entries[0].task, 'T');

    // Malformed events never throw out of the listener and never change the board.
    const evil = { id: 'child-a' };
    Object.defineProperty(evil, 'stopReason', { get() { throw new Error('boom'); } });
    assert.doesNotThrow(() => handlers.get('subagent/end')(evil));
    assert.doesNotThrow(() => handlers.get('subagent/end')(null));
    assert.doesNotThrow(() => handlers.get('subagent/end')({ id: 'child-a', stopReason: 'not-a-reason' }));
    assert.equal(tool.execute({ op: 'status' }, { agent: root }).entries[0].ended, 'aborted');

    handlers.get('subagent/start')({ runId: 'run-2', provider: 'local', parentSessionId: 'root-1', id: 'child-a', local: true });
    assert.doesNotMatch(card.text({ session: root.session }), /ended=/);
    assert.equal(Object.hasOwn(tool.execute({ op: 'status' }, { agent: root }).entries[0], 'ended'), false);
    // The receipt itself was never deleted or rewritten by lifecycle observation.
    assert.equal(tool.execute({ op: 'status' }, { agent: root }).entries[0].state, 'working');
    assert.equal(tool.execute({ op: 'status' }, { agent: root }).entries[0].next, 'finish');
  } finally {
    dispose();
  }
  assert.equal(registered.length, 0);
  assert.equal(contexts.length, 0);
  assert.equal(handlers.size, 0, 'lifecycle listeners are disposed with the plugin');
});

test('fallback display name: a non-root member whose session header says user still falls back to member, while the root stays lead', () => {
  const root = { id: 'root-u', session: { id: 'root-u', header: { origin: 'user' } } };
  const child = { id: 'child-u', session: { id: 'child-u', header: { origin: 'user' } } };
  const agents = new Map([['root-u', root], ['child-u', child]]);
  const ctx = {
    get(name) {
      if (name === 'subagents') return { rootOf: () => root, namesOf: () => ({}) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const board = createHandoffBoard({ ctx, now: () => 1 });
  assert.equal(board.execute({ op: 'post', args: { id: 'note', state: 'working', summary: 'anonymous member' } }, child).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'leadnote', state: 'working', summary: 'root note' } }, root).ok, true);
  const card = board.render(root.session);
  assert.match(card, /note\[working\/member\] "anonymous member"/);
  assert.doesNotMatch(card, /(?:^|; )note\[working\/lead\]/);
  assert.match(card, /leadnote\[working\/lead\] "root note"/);
  const childOwn = board.execute({ op: 'status' }, child);
  assert.equal(childOwn.entries.find((entry) => entry.id === 'note').owner, 'member');
});
