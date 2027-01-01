import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/index.js';
import { createHandoffBoard, resolveHandoffMember, HANDOFF_DEFAULTS } from '../lib/handoff.js';

function makeTree(options = {}) {
  const clock = { t: 1_000_000 };
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const a = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const b = { id: 'child-b', session: { id: 'child-b', header: { origin: 'subagent', delegationDepth: 1 } } };
  const otherRoot = { id: 'root-2', session: { id: 'root-2', header: { origin: 'user' } } };
  const otherChild = { id: 'child-c', session: { id: 'child-c', header: { origin: 'subagent', delegationDepth: 1 } } };
  const roots = new Map([
    [root, root], [a, root], [b, root],
    [otherRoot, otherRoot], [otherChild, otherRoot],
  ]);
  const names = new Map([
    [root, { self: 'lead' }],
    [a, { self: 'lead/worker-a', parent: 'lead' }],
    [b, { self: 'lead/worker-b', parent: 'lead' }],
    [otherRoot, { self: 'lead' }],
    [otherChild, { self: 'lead/worker-c', parent: 'lead' }],
  ]);
  const agents = new Map([
    ['root-1', root], ['child-a', a], ['child-b', b],
    ['root-2', otherRoot], ['child-c', otherChild],
  ]);
  const ctx = {
    get(name) {
      if (name === 'subagents') return { rootOf: (agent) => roots.get(agent) ?? agent, namesOf: (agent) => names.get(agent) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const board = createHandoffBoard({ ctx, now: () => clock.t, ...options });
  return { board, clock, ctx, root, a, b, otherRoot, otherChild, agents };
}

test('tree members share one board; receipts are self-reported and the card is bounded', () => {
  // Legacy everyone-sees-everything visibility; the independent-first default is covered separately below.
  const { board, root, a, b } = makeTree({ visibility: 'all' });
  assert.equal(board.render(root.session), '', 'no card before any receipt');

  const posted = board.execute({
    op: 'post',
    args: {
      id: 'r1',
      state: 'working',
      summary: 'Auditing verify-recognition edge cases',
      task: 'T1 audit',
      files: ['lib/work-state.js', 'test/verify-recognition.test.mjs'],
      verify: 'unknown',
      next: 'run local probes',
    },
  }, a);
  assert.equal(posted.ok, true);
  assert.equal(posted.recorded, true);
  assert.equal(posted.verified, false, 'receipts are never presented as verified');
  assert.equal(posted.persisted, false);
  assert.equal(posted.count, 1);
  assert.equal(posted.entry.owner, 'lead/worker-a');
  assert.equal(Object.hasOwn(posted.entry, 'ownerId'), false, 'session ids stay internal');

  const cardA = board.render(a.session);
  assert.match(cardA, /^\[HANDOFF\] self-reported, not verified; count=1 members=1 working=1 done=0 blocked=0 failed=0; /);
  assert.match(cardA, /r1\[working\/lead\/worker-a\] "Auditing verify-recognition edge cases" verify=unknown/);
  assert.equal(cardA.split('\n').length, 1);

  const done = board.execute({ op: 'post', args: { id: 'r2', state: 'done', summary: 'Rollback probe ready', verify: 'pass' } }, root);
  assert.equal(done.ok, true);
  const cardRoot = board.render(root.session);
  assert.match(cardRoot, /count=2 members=2 working=1 done=1 blocked=0 failed=0;/);
  assert.match(cardRoot, /r2\[done\/lead\] "Rollback probe ready" verify=pass/);
  assert.match(cardRoot, /r1\[working\/lead\/worker-a\]/);
  assert.match(board.render(b.session), /count=2 members=2/, 'siblings see the same tree board');

  const status = board.execute({ op: 'status' }, root);
  assert.equal(status.ok, true);
  assert.equal(status.persisted, false);
  assert.equal(status.count, 2);
  assert.deepEqual(status.entries.map((entry) => entry.id), ['r2', 'r1'], 'status lists newest update first');
  assert.deepEqual(status.entries[1].files, ['lib/work-state.js', 'test/verify-recognition.test.mjs']);
  assert.equal(status.entries[1].task, 'T1 audit');
  assert.equal(status.entries[1].next, 'run local probes');
  assert.equal(Object.hasOwn(status.entries[1], 'ownerId'), false);
  assert.match(status.text, /self-reported, not verified/);
  assert.match(status.text, /files=2/);
  assert.match(status.text, /next="run local probes"/);

  const one = board.execute({ op: 'status', args: { id: 'r1' } }, b);
  assert.equal(one.ok, true);
  assert.equal(one.entries.length, 1);
  assert.equal(one.count, 2, 'filtered status still reports full board count');
});

test('different trees are isolated; missing subagent services degrade to per-agent boards', () => {
  const { board, root, a, otherRoot, otherChild } = makeTree();
  assert.equal(board.execute({ op: 'post', args: { id: 'x1', state: 'working', summary: 'tree one only' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'y1', state: 'blocked', summary: 'tree two only' } }, otherChild).ok, true);
  assert.match(board.render(root.session), /x1/);
  assert.doesNotMatch(board.render(root.session), /y1/);
  assert.match(board.render(otherRoot.session), /y1/);
  assert.doesNotMatch(board.render(otherRoot.session), /x1/);
  assert.equal(board.execute({ op: 'status' }, otherRoot).count, 1);

  // Without subagents.rootOf/namesOf, each live agent is its own scope and the
  // display name falls back to lead/member from the session header.
  const lone = { id: 'solo-1', session: { id: 'solo-1', header: { origin: 'user' } } };
  const child = { id: 'solo-2', session: { id: 'solo-2', header: { origin: 'subagent' } } };
  const agents = new Map([['solo-1', lone], ['solo-2', child]]);
  const bare = createHandoffBoard({ ctx: { get: (name) => (name === 'agents' ? { get: (id) => agents.get(id) } : undefined) }, now: () => 1 });
  assert.deepEqual(resolveHandoffMember(bare === undefined ? {} : { get: () => undefined }, lone, lone.session), { scope: 'solo-1', ownerId: 'solo-1', name: 'lead', isRoot: true });
  assert.equal(bare.execute({ op: 'post', args: { id: 's1', state: 'done', summary: 'solo note' } }, lone).ok, true);
  assert.match(bare.render(lone.session), /s1\[done\/lead\] "solo note"/);
  assert.equal(bare.render(child.session), '', 'without a tree service the child has its own empty board');
  assert.equal(bare.execute({ op: 'post', args: { id: 's1', state: 'working', summary: 'child note' } }, child).ok, true);
  assert.match(bare.render(child.session), /s1\[working\/member\] "child note"/);
  assert.match(bare.render(lone.session), /s1\[done\/lead\]/);

  // A throwing catalog falls back rather than failing the tool or the card.
  const broken = { get: (name) => (name === 'subagents' ? { rootOf() { throw new Error('catalog unavailable'); }, namesOf() { throw new Error('catalog unavailable'); } } : undefined) };
  const safe = createHandoffBoard({ ctx: broken, now: () => 1 });
  assert.equal(safe.execute({ op: 'post', args: { id: 'k1', state: 'done', summary: 'survives broken catalog' } }, child).ok, true);
  assert.match(safe.render(child.session), /k1\[done\/member\]/);

  // If a name catalog falls back to Session ids for unnamed agents, they are
  // masked to tree labels and never rendered.
  const rawRoot = { id: 'session-root-9', session: { id: 'session-root-9', header: { origin: 'user' } } };
  const rawChild = { id: 'session-child-9', session: { id: 'session-child-9', header: { origin: 'subagent', delegationDepth: 1 } } };
  const rawAgents = new Map([[rawRoot.id, rawRoot], [rawChild.id, rawChild]]);
  const leakyCtx = {
    get(name) {
      if (name === 'subagents') return { rootOf: () => rawRoot, namesOf: (agent) => ({ self: agent.id }) };
      if (name === 'agents') return { get: (id) => rawAgents.get(id) };
      return undefined;
    },
  };
  const leaky = createHandoffBoard({ ctx: leakyCtx, now: () => 1 });
  assert.equal(leaky.execute({ op: 'post', args: { id: 'anon', state: 'done', summary: 'unnamed member' } }, rawChild).ok, true);
  const leakyCard = leaky.render(rawChild.session);
  assert.match(leakyCard, /anon\[done\/member\]/);
  assert.doesNotMatch(leakyCard, /session-child-9|session-root-9/);
  const leakyStatus = leaky.execute({ op: 'status' }, rawRoot);
  assert.doesNotMatch(JSON.stringify(leakyStatus), /session-child-9|session-root-9/);
});

test('ids are namespaced per member: the same short id coexists, updates and retracts touch only the caller own receipt', () => {
  const { board, root, a, b } = makeTree({ visibility: 'all' });
  assert.equal(board.execute({ op: 'post', args: { id: 'c1', state: 'working', summary: 'first version' } }, a).ok, true);
  // 0.11.0: b cannot squat on or overwrite a's id; b simply gets its own receipt under the same short id.
  const bPost = board.execute({ op: 'post', args: { id: 'c1', state: 'done', summary: 'someone else' } }, b);
  assert.equal(bPost.ok, true);
  assert.equal(bPost.count, 2);
  const both = board.execute({ op: 'status', args: { id: 'c1' } }, root);
  assert.equal(both.ok, true);
  assert.equal(both.count, 2);
  assert.deepEqual(both.entries.map((entry) => entry.owner), ['lead/worker-b', 'lead/worker-a'], 'newest update first; both owners are visible');
  assert.deepEqual(both.entries.map((entry) => entry.summary), ['someone else', 'first version']);

  const updated = board.execute({ op: 'post', args: { id: 'c1', state: 'done', summary: 'second version by owner', verify: 'pass' } }, a);
  assert.equal(updated.ok, true);
  assert.equal(updated.count, 2, 'owner update replaces only its own receipt in place');
  assert.equal(updated.entry.state, 'done');
  const afterUpdate = board.execute({ op: 'status', args: { id: 'c1' } }, root);
  assert.deepEqual(afterUpdate.entries.map((entry) => entry.summary), ['second version by owner', 'someone else']);

  // b retracts only b's c1; a's c1 is untouched. A second retract by b is NOT_FOUND even though a still has c1.
  const retracted = board.execute({ op: 'retract', args: { id: 'c1' } }, b);
  assert.equal(retracted.ok, true);
  assert.equal(retracted.removed, 1);
  assert.equal(retracted.count, 1);
  assert.equal(board.execute({ op: 'retract', args: { id: 'c1' } }, b).error, 'ZHAO_HANDOFF_NOT_FOUND');
  assert.deepEqual(board.execute({ op: 'status', args: { id: 'c1' } }, root).entries.map((entry) => entry.owner), ['lead/worker-a']);

  assert.equal(board.execute({ op: 'retract', args: { id: 'missing' } }, a).error, 'ZHAO_HANDOFF_NOT_FOUND');
  assert.equal(board.execute({ op: 'status', args: { id: 'missing' } }, a).error, 'ZHAO_HANDOFF_NOT_FOUND');
  const removed = board.execute({ op: 'retract', args: { id: 'c1' } }, a);
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, 1);
  assert.equal(removed.count, 0);
  assert.equal(board.render(root.session), '');
  assert.equal(board.execute({ op: 'retract', args: { id: 'c1' } }, a).error, 'ZHAO_HANDOFF_NOT_FOUND');
});

test('input validation is strict, bounded by code points, and never mutates the board', () => {
  const { board, a } = makeTree();
  const badCalls = [
    [null, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [[], 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: {}, extra: 1 }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'shout', args: {} }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: [] }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'bad id', state: 'working', summary: 'x' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'a'.repeat(25), state: 'working', summary: 'x' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'busy', summary: 'x' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 7 } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: ' \n\t ' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'a'.repeat(201) } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', extra: true } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', task: 't'.repeat(49) } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', files: 'a.js' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', files: [] } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', files: Array.from({ length: 17 }, () => 'f.js') } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', files: ['f.js', 2] } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', verify: 'probably' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'post', args: { id: 'ok', state: 'working', summary: 'x', next: 'n'.repeat(161) } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'status', args: { id: 'ok', extra: 1 } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'status', args: { id: 'bad id' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'retract', args: {} }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'clear', args: { all: 'yes' } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
    [{ op: 'clear', args: { everything: true } }, 'ZHAO_HANDOFF_INVALID_INPUT'],
  ];
  for (const [call, expected] of badCalls) {
    const result = board.execute(call, a);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(call)}`);
    assert.equal(result.error, expected);
  }
  assert.equal(board.execute({ op: 'status' }, a).count, 0);
  assert.equal(board.execute({ op: 'post', args: { id: 'ok', state: 'working', summary: 'x' } }, undefined).error, 'ZHAO_HANDOFF_NO_SESSION');
  const noArgs = board.execute({ op: 'status' }, a);
  assert.equal(noArgs.ok, true);

  // Limits count Unicode code points, not UTF-16 units.
  const emoji = '😀'.repeat(200);
  const accepted = board.execute({ op: 'post', args: { id: 'wide', state: 'working', summary: emoji, task: '题'.repeat(48), files: ['件'.repeat(120)], next: '步'.repeat(160) } }, a);
  assert.equal(accepted.ok, true);
  assert.equal(Array.from(accepted.entry.summary).length, 200);
});

test('TTL slides only on post; status and render never renew it', () => {
  const { board, clock, root, a, b } = makeTree();
  const t0 = clock.t;
  assert.equal(board.execute({ op: 'post', args: { id: 'early', state: 'working', summary: 'posted at t0' } }, a).ok, true);
  clock.t = t0 + 30 * 60 * 1000;
  assert.equal(board.execute({ op: 'post', args: { id: 'late', state: 'done', summary: 'posted at t0+30m' } }, b).ok, true);

  clock.t = t0 + 50 * 60 * 1000;
  assert.equal(board.execute({ op: 'status' }, root).count, 2, 'status at t0+50m sees both and must not renew either');
  assert.match(board.render(root.session), /count=2/);

  clock.t = t0 + 60 * 60 * 1000;
  assert.equal(board.execute({ op: 'status' }, root).count, 2, 'exactly at TTL the entry is still alive');
  clock.t = t0 + 60 * 60 * 1000 + 1;
  const mid = board.execute({ op: 'status' }, root);
  assert.equal(mid.count, 1, 'early expired one millisecond past TTL; late survives');
  assert.deepEqual(mid.entries.map((entry) => entry.id), ['late']);
  const card = board.render(root.session);
  assert.match(card, /count=1 members=1/);
  assert.doesNotMatch(card, /early/);

  clock.t = t0 + 90 * 60 * 1000 + 1;
  assert.equal(board.execute({ op: 'status' }, root).count, 0, 'late expires 60 minutes after its own post, not after the status');
  assert.equal(board.render(root.session), '');
  assert.equal(board.execute({ op: 'post', args: { id: 'early', state: 'done', summary: 'id reusable after expiry' } }, b).ok, true, 'expired ids can be reused by another member');
});

test('bounded memory: receipts evict the least recently updated; idle boards are LRU-evicted', () => {
  const { board, clock, root, a, b } = makeTree({ maxReceipts: 2 });
  const t0 = clock.t;
  assert.equal(board.execute({ op: 'post', args: { id: 'r1', state: 'working', summary: 'one' } }, a).ok, true);
  clock.t = t0 + 1;
  assert.equal(board.execute({ op: 'post', args: { id: 'r2', state: 'working', summary: 'two' } }, b).ok, true);
  clock.t = t0 + 2;
  assert.equal(board.execute({ op: 'post', args: { id: 'r2', state: 'blocked', summary: 'two updated' } }, b).ok, true, 'update refreshes recency');
  clock.t = t0 + 3;
  assert.equal(board.execute({ op: 'post', args: { id: 'r3', state: 'done', summary: 'three' } }, a).ok, true);
  const status = board.execute({ op: 'status' }, root);
  assert.equal(status.count, 2);
  assert.deepEqual(status.entries.map((entry) => entry.id).sort(), ['r2', 'r3'], 'r1 was least recently updated and got evicted');
  assert.equal(status.entries.find((entry) => entry.id === 'r2').state, 'blocked');

  // Independent boards for LRU: three roots, cap two boards.
  const clocks = { t: 100 };
  const mk = (id) => ({ id, session: { id, header: { origin: 'user' } } });
  const r1 = mk('root-a'); const r2 = mk('root-b'); const r3 = mk('root-c');
  const agents = new Map([[r1.id, r1], [r2.id, r2], [r3.id, r3]]);
  const lru = createHandoffBoard({ ctx: { get: (name) => (name === 'agents' ? { get: (id) => agents.get(id) } : undefined) }, now: () => clocks.t, maxBoards: 2 });
  assert.equal(lru.execute({ op: 'post', args: { id: 'x', state: 'working', summary: 'board A' } }, r1).ok, true);
  assert.equal(lru.execute({ op: 'post', args: { id: 'x', state: 'working', summary: 'board B' } }, r2).ok, true);
  assert.match(lru.render(r1.session), /board A/, 'render touches board A so B becomes the idle one');
  assert.equal(lru.execute({ op: 'post', args: { id: 'x', state: 'working', summary: 'board C' } }, r3).ok, true);
  assert.equal(lru.render(r2.session), '', 'idle board B was evicted by the cap');
  assert.match(lru.render(r1.session), /board A/);
  assert.match(lru.render(r3.session), /board C/);
  assert.equal(HANDOFF_DEFAULTS.maxBoards, 64);
  assert.equal(HANDOFF_DEFAULTS.maxReceipts, 24);
});

test('clear removes only the caller own receipts; only the root may clear all', () => {
  const { board, root, a, b } = makeTree({ visibility: 'all' });
  for (const [agent, id, summary] of [[a, 'a1', 'from a'], [b, 'b1', 'from b'], [root, 'l1', 'from lead']]) {
    assert.equal(board.execute({ op: 'post', args: { id, state: 'working', summary } }, agent).ok, true);
  }
  const bClear = board.execute({ op: 'clear' }, b);
  assert.equal(bClear.ok, true);
  assert.equal(bClear.removed, 1);
  assert.equal(bClear.count, 2);
  assert.deepEqual(board.execute({ op: 'status' }, root).entries.map((entry) => entry.id).sort(), ['a1', 'l1']);

  const denied = board.execute({ op: 'clear', args: { all: true } }, a);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'ZHAO_HANDOFF_NOT_ROOT');
  assert.equal(board.execute({ op: 'status' }, root).count, 2);

  const ownOnly = board.execute({ op: 'clear' }, root);
  assert.equal(ownOnly.removed, 1, 'root without all still clears only its own receipt');
  assert.deepEqual(board.execute({ op: 'status' }, root).entries.map((entry) => entry.id), ['a1']);

  assert.equal(board.execute({ op: 'clear', args: { all: true } }, a).ok, false, 'non-root still cannot clear all');
  const all = board.execute({ op: 'clear', args: { all: true } }, root);
  assert.equal(all.ok, true);
  assert.equal(all.removed, 1);
  assert.equal(all.count, 0);
  assert.equal(board.render(root.session), '');
  const again = board.execute({ op: 'clear' }, root);
  assert.equal(again.ok, true);
  assert.equal(again.removed, 0);
});

test('card prioritises blocked/failed/working, caps entries and excerpts, and sanitises hostile text', () => {
  const { board, root, a, b } = makeTree();
  // 8 receipts: 4 done first, then 2 working, 1 blocked, 1 failed.
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(board.execute({ op: 'post', args: { id: `d${i}`, state: 'done', summary: `done item ${i}` } }, a).ok, true);
  }
  assert.equal(board.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'working item 1' } }, a).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'w2', state: 'working', summary: 'working item 2' } }, b).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'b1', state: 'blocked', summary: 'waiting for fixture' } }, b).ok, true);
  assert.equal(board.execute({ op: 'post', args: { id: 'f1', state: 'failed', summary: 'probe crashed' } }, a).ok, true);

  const card = board.render(root.session);
  assert.match(card, /count=8 members=2 working=2 done=4 blocked=1 failed=1;/);
  assert.match(card, /b1\[blocked\//);
  assert.match(card, /f1\[failed\//);
  assert.match(card, /w1\[working\/lead\/worker-a\]/);
  assert.match(card, /w2\[working\/lead\/worker-b\]/);
  assert.match(card, /d4\[done\//, 'newest done fills remaining slots');
  assert.match(card, /d3\[done\//);
  assert.doesNotMatch(card, /d1\[|d2\[/, 'oldest done receipts are omitted first');
  assert.match(card, /; \.\.\.$|…$/, 'overflow is marked');
  assert.ok(card.length <= 640);
  assert.equal(card.split('\n').length, 1);

  // Hostile/awkward text: newlines, ANSI CSI, zero-width, bidi override, quotes, emoji.
  const hostile = '"quoted"\nsecond line\u001b[31mred\u001b[0m\u200b\u202e 😀 "tail"';
  const other = makeTree();
  assert.equal(other.board.execute({ op: 'post', args: { id: 'h1', state: 'working', summary: hostile } }, other.a).ok, true);
  const hostileCard = other.board.render(other.root.session);
  assert.equal(hostileCard.split('\n').length, 1);
  assert.equal(hostileCard.isWellFormed(), true);
  assert.doesNotMatch(hostileCard, /\u001b|[\u200b\u202e]/);
  assert.match(hostileCard, /"'quoted' second line red 😀 'tail'"/);

  // Long summary: at most 48 code points in the card excerpt, ellipsis, never split surrogates.
  const long = makeTree();
  assert.equal(long.board.execute({ op: 'post', args: { id: 'long', state: 'working', summary: '😀'.repeat(200) } }, long.a).ok, true);
  const longCard = long.board.render(long.root.session);
  assert.equal(longCard.isWellFormed(), true);
  const quoted = /"([^"]*)"/.exec(longCard)[1];
  assert.equal(Array.from(quoted).length, 48);
  assert.match(quoted, /…$/);
  assert.ok(longCard.length <= 640);

  // Tight budgets shrink excerpts, then drop lower-priority entries, never breaking structure.
  for (const maxChars of [180, 120, 60]) {
    const tight = makeTree({ maxChars });
    for (let i = 1; i <= 6; i += 1) {
      assert.equal(tight.board.execute({ op: 'post', args: { id: `t${i}`, state: 'working', summary: `a fairly long summary number ${i} with extra words` } }, tight.a).ok, true);
    }
    const line = tight.board.render(tight.root.session);
    assert.ok(line.length <= maxChars, `maxChars=${maxChars} got ${line.length}`);
    assert.equal(line.split('\n').length, 1);
    assert.equal(line.isWellFormed(), true);
    assert.match(line, /^\[HANDOFF\] self-reported, not verified;/);
  }
});

test('root disposal drops its board; child disposal keeps a finished handoff readable for the lead', () => {
  const { board, root, a, b } = makeTree();
  assert.equal(board.execute({ op: 'post', args: { id: 'a1', state: 'done', summary: 'audit finished', verify: 'pass' } }, a).ok, true);
  board.forget(a.session);
  assert.match(board.render(root.session), /a1\[done\/lead\/worker-a\] "audit finished"/, 'child disposal must not erase what the lead still needs');
  assert.equal(board.execute({ op: 'post', args: { id: 'b1', state: 'working', summary: 'still going' } }, b).ok, true);
  board.forget(root.session);
  assert.equal(board.render(root.session), '');
  assert.equal(board.render(b.session), '');
  assert.equal(board.execute({ op: 'status' }, b).count, 0);
  assert.equal(board.forget(undefined), undefined);
  assert.equal(board.dispose(), undefined);
});

test('tool-zhao registers zhao_handoff and wires the optional [HANDOFF] context', async () => {
  const registered = [];
  const contexts = [];
  const listeners = new Map();
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const child = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const agents = new Map([['root-1', root], ['child-a', child]]);
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => { const index = registered.indexOf(definition); if (index >= 0) registered.splice(index, 1); };
      },
    },
    on(event, listener) {
      const bucket = listeners.get(event) || [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return () => { const index = bucket.indexOf(listener); if (index >= 0) bucket.splice(index, 1); };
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
    assert.deepEqual(registered.map((item) => item.name).sort(), ['zhao_check', 'zhao_claims', 'zhao_handoff', 'zhao_mirror', 'zhao_watch']);
    const tool = registered.find((item) => item.name === 'zhao_handoff');
    assert.equal(tool.parameters.type, 'object');
    assert.equal(tool.parameters.properties.op.enum.includes('post'), true);
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(tool.output.schema.required.includes('text'), true);
    const card = contexts.find((item) => item.name === 'zhao:handoff');
    assert.ok(card, 'zhao:handoff context is registered');
    assert.equal(card.order, 239);
    assert.equal(card.required, false);
    assert.equal(card.interpolate, false);
    assert.equal(card.text({ session: root.session }), '', 'card is silent without receipts');

    const posted = await tool.execute({ op: 'post', args: { id: 'w1', state: 'blocked', summary: 'need the fixture path', next: 'lead to confirm' } }, { agent: child });
    assert.equal(posted.ok, true);
    assert.equal(posted.verified, false);
    const rendered = card.text({ session: root.session });
    assert.match(rendered, /^\[HANDOFF\] self-reported, not verified; count=1 members=1 working=0 done=0 blocked=1 failed=0;/);
    assert.match(rendered, /w1\[blocked\/lead\/worker-a\] "need the fixture path"/);
    assert.match(card.text({ session: child.session }), /w1\[blocked\/lead\/worker-a\]/);
    assert.equal(tool.output.render({ op: 'status' }, posted)[0].text, posted.text);

    for (const listener of [...(listeners.get('session/disposed') || [])]) listener(root.session);
    assert.equal(card.text({ session: root.session }), '', 'root session disposal clears its board');
    assert.equal(card.text({ session: child.session }), '');
  } finally {
    dispose();
  }
  assert.equal(registered.length, 0);
  assert.equal(contexts.length, 0);
});
