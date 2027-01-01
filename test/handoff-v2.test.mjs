import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/index.js';
import { createHandoffBoard, HANDOFF_DEFAULTS } from '../lib/handoff.js';

// 0.11.0 collaboration safeguards: independent-first visibility, per-member
// namespaces/quotas, merge updates and advisory write-set overlaps.

function makeTree(options = {}) {
  const clock = { t: 1_000_000 };
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const a = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const b = { id: 'child-b', session: { id: 'child-b', header: { origin: 'subagent', delegationDepth: 1 } } };
  const c = { id: 'child-c', session: { id: 'child-c', header: { origin: 'subagent', delegationDepth: 1 } } };
  const roots = new Map([[root, root], [a, root], [b, root], [c, root]]);
  const names = new Map([
    [root, { self: 'lead' }],
    [a, { self: 'lead/worker-a', parent: 'lead' }],
    [b, { self: 'lead/worker-b', parent: 'lead' }],
    [c, { self: 'lead/worker-c', parent: 'lead' }],
  ]);
  const agents = new Map([['root-1', root], ['child-a', a], ['child-b', b], ['child-c', c]]);
  const ctx = {
    get(name) {
      if (name === 'subagents') return { rootOf: (agent) => roots.get(agent) ?? agent, namesOf: (agent) => names.get(agent) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const board = createHandoffBoard({ ctx, now: () => clock.t, ...options });
  return { board, clock, ctx, root, a, b, c };
}

test('default visibility is independent-first: the lead sees all, a member sees only own receipts and the lead broadcasts', () => {
  assert.equal(HANDOFF_DEFAULTS.visibility, 'independent');
  const { board, root, a, b } = makeTree();

  const aPost = board.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'worker a private progress' } }, a);
  assert.equal(aPost.ok, true);
  assert.equal(aPost.count, 1, 'a sees its own receipt');
  assert.equal(board.execute({ op: 'status' }, b).count, 0, 'b sees nothing while only a peer has posted');
  assert.equal(board.render(b.session), '', 'hidden peer receipts do not even produce a card');
  assert.equal(board.execute({ op: 'status', args: { id: 'w1' } }, b).error, 'ZHAO_HANDOFF_NOT_FOUND');
  assert.equal(board.execute({ op: 'retract', args: { id: 'w1' } }, b).error, 'ZHAO_HANDOFF_NOT_FOUND');
  assert.match(board.render(root.session), /^\[HANDOFF\] self-reported, not verified; count=1 members=1 working=1 done=0 blocked=0 failed=0; w1\[working\/lead\/worker-a\] "worker a private progress"/, 'the lead still oversees every member');

  // Same short id is a private namespace: b's w1 does not overwrite a's w1.
  const bPost = board.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'worker b private progress' } }, b);
  assert.equal(bPost.ok, true);
  assert.equal(bPost.count, 1, 'b sees only its own receipt so far');
  const cardB = board.render(b.session);
  assert.match(cardB, /count=1 members=1/);
  assert.match(cardB, /worker b private progress/);
  assert.doesNotMatch(cardB, /worker a private progress|lead\/worker-a/);

  const rootPost = board.execute({ op: 'post', args: { id: 'plan', state: 'working', summary: 'lead broadcast: fixture moved' } }, root);
  assert.equal(rootPost.ok, true);
  assert.equal(rootPost.count, 3, 'the lead sees all three receipts');

  const cardA = board.render(a.session);
  assert.match(cardA, /count=2 members=2 working=2 done=0 blocked=0 failed=0;/);
  assert.match(cardA, /w1\[working\/lead\/worker-a\] "worker a private progress"/);
  assert.match(cardA, /plan\[working\/lead\] "lead broadcast: fixture moved"/);
  assert.doesNotMatch(cardA, /worker b private progress|worker-b/);

  const statusB = board.execute({ op: 'status' }, b);
  assert.equal(statusB.ok, true);
  assert.equal(statusB.count, 2, 'b sees its own receipt plus the lead broadcast');
  assert.deepEqual(statusB.entries.map((entry) => entry.id), ['plan', 'w1']);
  assert.deepEqual(statusB.entries.map((entry) => entry.owner), ['lead', 'lead/worker-b']);
  assert.doesNotMatch(statusB.text, /worker a private progress|worker-a/);
  assert.equal(board.execute({ op: 'status', args: { id: 'w1' } }, b).entries.length, 1, 'status{id} resolves only the caller own namespaced receipt');

  const statusRoot = board.execute({ op: 'status' }, root);
  assert.equal(statusRoot.count, 3);
  const bothW1 = board.execute({ op: 'status', args: { id: 'w1' } }, root);
  assert.deepEqual(bothW1.entries.map((entry) => entry.owner).sort(), ['lead/worker-a', 'lead/worker-b'], 'the lead can inspect same-named receipts from different members');
  assert.match(board.render(root.session), /count=3 members=3.*w1\[working\/lead\/worker-b\].*w1\[working\/lead\/worker-a\]/, 'lead card lists newest first within the same state');

  // b clearing its own receipts leaves a's receipt and the lead broadcast intact.
  const bClear = board.execute({ op: 'clear' }, b);
  assert.equal(bClear.ok, true);
  assert.equal(bClear.removed, 1);
  assert.equal(bClear.count, 1, 'only the lead broadcast remains visible to b');
  assert.match(board.render(a.session), /worker a private progress/);
  assert.equal(board.execute({ op: 'status' }, root).count, 2);
});

test('visibility all restores full sibling view; invalid values fall back to independent', () => {
  const open = makeTree({ visibility: 'all' });
  assert.equal(open.board.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'from a' } }, open.a).ok, true);
  assert.equal(open.board.execute({ op: 'post', args: { id: 'w2', state: 'working', summary: 'from b' } }, open.b).ok, true);
  const cardB = open.board.render(open.b.session);
  assert.match(cardB, /count=2 members=2/);
  assert.match(cardB, /from a/);
  assert.equal(open.board.execute({ op: 'status' }, open.b).count, 2);

  const invalid = makeTree({ visibility: 'everyone' });
  assert.equal(invalid.board.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'from a' } }, invalid.a).ok, true);
  assert.equal(invalid.board.render(invalid.b.session), '', 'an unknown visibility never widens the default');
});

test('updates merge optional fields: omitted keeps, null clears, a value replaces; invalid input changes nothing', () => {
  const { board, root, a } = makeTree({ visibility: 'all' });
  const first = board.execute({
    op: 'post',
    args: { id: 'task1', state: 'working', summary: 'v1', task: 'T-1', files: ['src/a.js'], verify: 'unknown', next: 'write tests' },
  }, a);
  assert.equal(first.ok, true);
  assert.equal(first.entry.task, 'T-1');
  assert.deepEqual(first.entry.files, ['src/a.js']);
  assert.equal(first.entry.verify, 'unknown');
  assert.equal(first.entry.next, 'write tests');
  assert.match(first.text, /已登记回执/);

  // The common "I am done" update gives only state/summary/verify: task, files and next survive.
  const done = board.execute({ op: 'post', args: { id: 'task1', state: 'done', summary: 'v2 done', verify: 'fail' } }, a);
  assert.equal(done.ok, true);
  assert.match(done.text, /已更新回执/);
  assert.equal(done.entry.state, 'done');
  assert.equal(done.entry.task, 'T-1');
  assert.deepEqual(done.entry.files, ['src/a.js']);
  assert.equal(done.entry.verify, 'fail', 'an explicit value replaces the old one');
  assert.equal(done.entry.next, 'write tests');

  // Omitting verify keeps the previous self-reported value.
  const again = board.execute({ op: 'post', args: { id: 'task1', state: 'done', summary: 'v3' } }, a);
  assert.equal(again.entry.verify, 'fail');
  assert.equal(again.entry.task, 'T-1');

  // null clears an optional field explicitly.
  const cleared = board.execute({
    op: 'post',
    args: { id: 'task1', state: 'done', summary: 'v4', task: null, files: null, verify: null, next: null },
  }, a);
  assert.equal(cleared.ok, true);
  for (const field of ['task', 'files', 'verify', 'next']) assert.equal(Object.hasOwn(cleared.entry, field), false, `${field} was cleared`);
  const listed = board.execute({ op: 'status', args: { id: 'task1' } }, root);
  assert.equal(Object.hasOwn(listed.entries[0], 'files'), false);

  // null on a brand-new receipt simply means absent.
  const fresh = board.execute({ op: 'post', args: { id: 'fresh', state: 'working', summary: 'new', task: null, files: null, verify: null, next: null } }, a);
  assert.equal(fresh.ok, true);
  for (const field of ['task', 'files', 'verify', 'next']) assert.equal(Object.hasOwn(fresh.entry, field), false);

  // Validation still happens before any mutation: a bad optional field leaves the stored receipt untouched.
  const rejected = board.execute({ op: 'post', args: { id: 'task1', state: 'blocked', summary: 'should not land', task: 7 } }, a);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'ZHAO_HANDOFF_INVALID_INPUT');
  const after = board.execute({ op: 'status', args: { id: 'task1' } }, root);
  assert.equal(after.entries[0].state, 'done');
  assert.equal(after.entries[0].summary, 'v4');
});

test('self-reported files yield advisory cross-owner overlaps in detail for a viewer who can see the other receipts (visibility all)', () => {
  const { board, root, a, b } = makeTree({ visibility: 'all' });
  const a1 = board.execute({
    op: 'post',
    args: { id: 'a1', state: 'working', summary: 'implement auth', files: ['src/Auth/Login.ts', 'lib\\shared.ts', './docs/guide.md', 'src/only-a.ts'] },
  }, a);
  assert.equal(a1.ok, true);
  assert.deepEqual(a1.overlaps, []);
  assert.equal(a1.hiddenOverlapCount, 0);
  assert.equal(Object.hasOwn(a1.entry, 'overlap'), false);

  // b declares equivalent spellings plus a directory that contains one of a's files.
  const b1 = board.execute({
    op: 'post',
    args: { id: 'b1', state: 'working', summary: 'write auth tests', files: ['src/auth/login.ts', 'lib/shared.ts', 'docs/guide.md', 'src/auth'] },
  }, b);
  assert.equal(b1.ok, true, 'an overlap is a hint, never a rejection');
  assert.equal(b1.overlaps.length, 1);
  assert.equal(b1.overlaps[0].id, 'a1');
  assert.equal(b1.overlaps[0].owner, 'lead/worker-a');
  assert.deepEqual(b1.overlaps[0].files, ['src/auth/login.ts', 'lib/shared.ts', 'docs/guide.md', 'src/auth']);
  assert.equal(b1.hiddenOverlapCount, 0, 'everyone is visible in this mode');
  assert.equal(b1.entry.overlap, 1);
  assert.match(b1.text, /注意：你自报的 files 与 1 条其他成员回执重叠/);
  assert.match(b1.text, /a1\[lead\/worker-a\]：src\/auth\/login\.ts、lib\/shared\.ts、docs\/guide\.md/);
  assert.match(b1.text, /不是锁，不阻断写入/);

  // The lead's card flags both sides without dropping either entry.
  const cardRoot = board.render(root.session);
  assert.match(cardRoot, /count=2 members=2/);
  assert.match(cardRoot, /a1\[working\/lead\/worker-a\].*overlap=1/);
  assert.match(cardRoot, /b1\[working\/lead\/worker-b\].*overlap=1/);
  assert.equal((cardRoot.match(/ overlap=1/g) || []).length, 2);
  assert.ok(cardRoot.length <= 640);

  const statusA = board.execute({ op: 'status' }, a);
  assert.equal(statusA.count, 2);
  assert.equal(statusA.entries.find((entry) => entry.id === 'a1').overlap, 1);
  // status text lists the caller's original spellings (the comparison keys above are canonicalized only for matching).
  assert.match(statusA.text, /files=4\[src\/Auth\/Login\.ts, lib\\shared\.ts, \.\/docs\/guide\.md, src\/only-a\.ts\] overlap=1/);

  // Same-owner receipts never overlap each other: a2 shares a file with a1 but only b1 is reported.
  const a2 = board.execute({ op: 'post', args: { id: 'a2', state: 'working', summary: 'follow-up on login', files: ['src/Auth/Login.ts'] } }, a);
  assert.equal(a2.ok, true);
  assert.deepEqual(a2.overlaps.map((item) => item.id), ['b1']);
  assert.equal(a2.hiddenOverlapCount, 0);
  assert.equal(a2.entry.overlap, 1);

  // An update without files keeps them (merge) and the overlap is recomputed against the live board.
  const bDone = board.execute({ op: 'post', args: { id: 'b1', state: 'done', summary: 'auth tests done' } }, b);
  assert.equal(bDone.ok, true);
  assert.deepEqual(bDone.entry.files, ['src/auth/login.ts', 'lib/shared.ts', 'docs/guide.md', 'src/auth']);
  assert.deepEqual(bDone.overlaps.map((item) => item.id).sort(), ['a1', 'a2']);
  assert.equal(bDone.hiddenOverlapCount, 0);
  assert.equal(bDone.entry.overlap, 2);
  assert.match(bDone.text, /与 2 条其他成员回执重叠/);

  // Clearing files removes the advisory immediately.
  const bCleared = board.execute({ op: 'post', args: { id: 'b1', state: 'done', summary: 'no file list anymore', files: null } }, b);
  assert.equal(bCleared.ok, true);
  assert.deepEqual(bCleared.overlaps, []);
  assert.equal(bCleared.hiddenOverlapCount, 0);
  assert.equal(Object.hasOwn(bCleared.entry, 'overlap'), false);
  assert.doesNotMatch(board.render(root.session), / overlap=/);
  assert.equal(board.execute({ op: 'status', args: { id: 'a2' } }, a).entries[0].overlap, undefined);

  // Unrelated paths and receipts without files never produce an overlap.
  const b2 = board.execute({ op: 'post', args: { id: 'b2', state: 'working', summary: 'unrelated', files: ['src/auth2/login.ts'] } }, b);
  assert.equal(b2.ok, true);
  assert.deepEqual(b2.overlaps, [], 'a sibling directory with a different name is not an ancestor overlap');
  assert.equal(b2.hiddenOverlapCount, 0);

  // Internal "/./" segments fold; a bare "/" is the filesystem root and overlaps anything.
  const dotted = makeTree({ visibility: 'all' });
  assert.equal(dotted.board.execute({ op: 'post', args: { id: 'e1', state: 'working', summary: 'dotted', files: ['a/./b.js'] } }, dotted.a).ok, true);
  const e2 = dotted.board.execute({ op: 'post', args: { id: 'e2', state: 'working', summary: 'clean', files: ['a/b.js'] } }, dotted.b);
  assert.deepEqual(e2.overlaps.map((item) => item.id), ['e1']);
  assert.deepEqual(e2.overlaps[0].files, ['a/b.js']);
  const slash = makeTree({ visibility: 'all' });
  assert.equal(slash.board.execute({ op: 'post', args: { id: 's1', state: 'working', summary: 'root path', files: ['/'] } }, slash.a).ok, true);
  const s2 = slash.board.execute({ op: 'post', args: { id: 's2', state: 'working', summary: 'any path', files: ['anything.txt'] } }, slash.b);
  assert.deepEqual(s2.overlaps.map((item) => item.id), ['s1']);
  assert.deepEqual(s2.overlaps[0].files, ['anything.txt']);
});

test('independent visibility redacts hidden peers from post.overlap details; only counts remain as coordination signals', () => {
  const { board, root, a, b, c } = makeTree();
  const b1 = board.execute({
    op: 'post',
    args: { id: 'secret-plan', state: 'working', summary: 'TOP SECRET b summary', task: 'secret task', files: ['src/pay/ledger.js', 'docs/b.md'], verify: 'pass', next: 'secret next' },
  }, b);
  assert.equal(b1.ok, true);
  assert.deepEqual(b1.overlaps, []);
  assert.equal(b1.hiddenOverlapCount, 0);
  const c1 = board.execute({ op: 'post', args: { id: 'secret-c', state: 'working', summary: 'TOP SECRET c summary', files: ['src/ui/app.tsx'] } }, c);
  assert.equal(c1.ok, true);

  // a overlaps b's self-reported ledger path, but b is hidden from a.
  const a1 = board.execute({ op: 'post', args: { id: 'a1', state: 'done', summary: 'a done', files: ['src/pay/ledger.js'] } }, a);
  assert.equal(a1.ok, true);
  assert.deepEqual(a1.overlaps, [], 'hidden hits are never named in the structured overlaps list');
  assert.equal(a1.hiddenOverlapCount, 1);
  assert.equal(a1.entry.overlap, 1, 'the count on the caller own receipt stays available as a coordination signal');
  assert.match(a1.text, /注意：你自报的 files 与 1 条当前不可见的其他成员回执重叠（只报数量，不列 id、名称或路径）/);
  assert.match(a1.text, /不是锁，不阻断写入/);
  const secrets = ['secret-plan', 'secret-c', 'worker-b', 'worker-c', 'TOP SECRET', 'secret task', 'secret next', 'docs/b.md', 'src/ui/app.tsx', 'verify=pass'];
  for (const secret of secrets) {
    assert.equal(a1.text.includes(secret), false, `post text must not mention hidden ${secret}`);
    assert.equal(JSON.stringify(a1).includes(secret), false, `post result must not mention hidden ${secret}`);
  }
  assert.equal(a1.text.includes('src/pay/ledger.js'), false, 'the hidden-only notice does not even echo which of the caller paths matched');

  const cardA = board.render(a.session);
  assert.match(cardA, /count=1 members=1/);
  assert.match(cardA, /a1\[done\/lead\/worker-a\].*overlap=1/);
  assert.doesNotMatch(cardA, /secret-plan|secret-c|worker-b|worker-c|TOP SECRET|docs\/b\.md|src\/ui\/app\.tsx/);
  const statusA = board.execute({ op: 'status' }, a);
  assert.equal(statusA.count, 1);
  assert.equal(statusA.entries[0].overlap, 1);
  assert.match(statusA.text, /files=1\[src\/pay\/ledger\.js\] overlap=1/);
  assert.doesNotMatch(statusA.text, /secret-plan|secret-c|worker-b|worker-c|TOP SECRET|docs\/b\.md|src\/ui\/app\.tsx/);

  // Updating the caller own receipt (merge keeps files) recomputes the count but still only says "1 hidden".
  const aDone = board.execute({ op: 'post', args: { id: 'a1', state: 'done', summary: 'a done v2' } }, a);
  assert.equal(aDone.ok, true);
  assert.deepEqual(aDone.entry.files, ['src/pay/ledger.js']);
  assert.equal(Object.hasOwn(aDone.entry, '_fileKeys'), false, 'internal key cache is never part of the public entry');
  assert.equal(JSON.stringify(aDone).includes('_fileKeys'), false, 'internal key cache is never serialized in post results');
  assert.deepEqual(aDone.overlaps, []);
  assert.equal(aDone.hiddenOverlapCount, 1);
  assert.equal(aDone.entry.overlap, 1);
  assert.match(aDone.text, /与 1 条当前不可见的其他成员回执重叠（只报数量，不列 id、名称或路径）/);
  for (const secret of ['secret-plan', 'secret-c', 'worker-b', 'worker-c', 'TOP SECRET']) assert.equal(aDone.text.includes(secret), false);

  // Wildcard "." overlaps every peer with files, but a hidden peer is only counted: no id, name or path enumeration.
  const wild = board.execute({ op: 'post', args: { id: 'wild', state: 'working', summary: 'probe', files: ['.'] } }, a);
  assert.equal(wild.ok, true);
  assert.deepEqual(wild.overlaps, []);
  assert.equal(wild.hiddenOverlapCount, 2);
  assert.equal(wild.entry.overlap, 2);
  assert.match(wild.text, /与 2 条当前不可见的其他成员回执重叠（只报数量，不列 id、名称或路径）/);
  for (const secret of secrets) {
    assert.equal(wild.text.includes(secret), false, `wildcard probe must not enumerate hidden ${secret}`);
    assert.equal(JSON.stringify(wild).includes(secret), false);
  }

  // The lead sees everything and can coordinate: detailed counts and summaries are all visible to the root.
  const rootStatus = board.execute({ op: 'status' }, root);
  assert.equal(rootStatus.count, 4);
  assert.equal(rootStatus.entries.find((entry) => entry.id === 'secret-plan').overlap, 2, 'b overlaps a1 and wild');
  assert.equal(rootStatus.entries.find((entry) => entry.id === 'secret-c').overlap, 1, 'c overlaps wild only');
  assert.equal(rootStatus.entries.find((entry) => entry.id === 'wild').overlap, 2);
  assert.match(rootStatus.text, /TOP SECRET b summary/);
  const cardRoot = board.render(root.session);
  assert.match(cardRoot, /count=4 members=3/);
  assert.match(cardRoot, /secret-plan\[working\/lead\/worker-b\] "TOP SECRET b summary".*overlap=2/);
  assert.ok(cardRoot.length <= 640);

  // Mixed visible + hidden hits: the visible lead receipt is named, the hidden peer is only counted.
  const mixed = makeTree();
  assert.equal(mixed.board.execute({ op: 'post', args: { id: 'broadcast', state: 'working', summary: 'lead note', files: ['src/core.ts'] } }, mixed.root).ok, true);
  assert.equal(mixed.board.execute({ op: 'post', args: { id: 'hidden-peer', state: 'working', summary: 'HIDDEN SUMMARY', files: ['src/core.ts'] } }, mixed.b).ok, true);
  const mine = mixed.board.execute({ op: 'post', args: { id: 'mine', state: 'working', summary: 'my work', files: ['src/core.ts'] } }, mixed.a);
  assert.equal(mine.ok, true);
  assert.deepEqual(mine.overlaps.map((item) => item.id), ['broadcast'], 'only the visible lead receipt is detailed');
  assert.deepEqual(mine.overlaps[0], { id: 'broadcast', owner: 'lead', files: ['src/core.ts'] });
  assert.equal(mine.hiddenOverlapCount, 1);
  assert.equal(mine.entry.overlap, 2, 'visible + hidden receipts both count');
  assert.match(mine.text, /与 2 条其他成员回执重叠（broadcast\[lead\]：src\/core\.ts；另有 1 条当前不可见的其他成员回执重叠（只报数量））/);
  for (const secret of ['hidden-peer', 'worker-b', 'HIDDEN SUMMARY']) assert.equal(mine.text.includes(secret), false);
});

test('per-member quota stops one member from evicting peers; evictions are reported; the board cap still bounds the whole tree', () => {
  assert.equal(HANDOFF_DEFAULTS.maxPerOwner, 8);
  assert.equal(HANDOFF_DEFAULTS.maxReceipts, 24);
  const { board, clock, root, a, b } = makeTree({ maxPerOwner: 2 });
  const t0 = clock.t;
  assert.equal(board.execute({ op: 'post', args: { id: 'a1', state: 'working', summary: 'a one' } }, a).ok, true);
  clock.t = t0 + 1;
  assert.equal(board.execute({ op: 'post', args: { id: 'b1', state: 'working', summary: 'b one' } }, b).ok, true);
  clock.t = t0 + 2;
  assert.equal(board.execute({ op: 'post', args: { id: 'a2', state: 'working', summary: 'a two' } }, a).ok, true);
  clock.t = t0 + 3;
  const third = board.execute({ op: 'post', args: { id: 'a3', state: 'working', summary: 'a three' } }, a);
  assert.equal(third.ok, true);
  assert.deepEqual(third.evicted, [{ id: 'a1', owner: 'lead/worker-a' }], 'only the poster own oldest receipt is evicted by its quota');
  assert.equal(third.hiddenEvictedCount, 0);
  assert.equal(third.count, 2, 'a sees its two own receipts');
  assert.match(third.text, /因上限淘汰了 1 条最久未更新的回执（a1\[lead\/worker-a\]）/);
  const rootView = board.execute({ op: 'status' }, root);
  assert.equal(rootView.count, 3, 'peers and the lead still have b1');
  assert.deepEqual(rootView.entries.map((entry) => entry.id).sort(), ['a2', 'a3', 'b1']);

  // The board-wide cap is still a hard bound. An established member recycles its own oldest receipt first (here y1), so x1 and x2 survive.
  const capped = makeTree({ maxReceipts: 3, maxPerOwner: 5 });
  const t = capped.clock.t;
  assert.equal(capped.board.execute({ op: 'post', args: { id: 'x1', state: 'working', summary: 'x one' } }, capped.a).ok, true);
  capped.clock.t = t + 1;
  assert.equal(capped.board.execute({ op: 'post', args: { id: 'x2', state: 'working', summary: 'x two' } }, capped.a).ok, true);
  capped.clock.t = t + 2;
  assert.equal(capped.board.execute({ op: 'post', args: { id: 'y1', state: 'working', summary: 'y one' } }, capped.b).ok, true);
  capped.clock.t = t + 3;
  const y2 = capped.board.execute({ op: 'post', args: { id: 'y2', state: 'working', summary: 'y two' } }, capped.b);
  assert.equal(y2.ok, true);
  assert.deepEqual(y2.evicted, [{ id: 'y1', owner: 'lead/worker-b' }]);
  assert.equal(y2.hiddenEvictedCount, 0);
  assert.match(y2.text, /因上限淘汰了 1 条最久未更新的回执（y1\[lead\/worker-b\]）/);
  assert.equal(capped.board.execute({ op: 'status' }, capped.root).count, 3);
  assert.deepEqual(capped.board.execute({ op: 'status' }, capped.root).entries.map((entry) => entry.id).sort(), ['x1', 'x2', 'y2']);
});

test('global-cap evictions redact hidden peers; established members recycle their own first; zero-removal clear is not an existence oracle', () => {
  // A member with no older receipts of its own who posts onto a full board still triggers the hard cap:
  // the globally oldest receipt (here a1, hidden from c) is evicted, but c only learns the count.
  const { board, clock, root, a, b, c } = makeTree({ maxReceipts: 2, maxPerOwner: 5 });
  const t = clock.t;
  assert.equal(board.execute({ op: 'post', args: { id: 'a1', state: 'working', summary: 'a one' } }, a).ok, true);
  clock.t = t + 1;
  assert.equal(board.execute({ op: 'post', args: { id: 'a2', state: 'working', summary: 'a two' } }, a).ok, true);
  clock.t = t + 2;
  const c1 = board.execute({ op: 'post', args: { id: 'c1', state: 'working', summary: 'c one' } }, c);
  assert.equal(c1.ok, true);
  assert.deepEqual(c1.evicted, [], 'the hidden victim is not named');
  assert.equal(c1.hiddenEvictedCount, 1);
  assert.equal(c1.count, 1, 'c sees only its own receipt');
  assert.match(c1.text, /因上限淘汰了 1 条当前不可见的其他成员回执（只报数量，不列 id 或名称）/);
  for (const secret of ['a1', 'worker-a', 'a one']) assert.equal(c1.text.includes(secret), false);
  assert.deepEqual(board.execute({ op: 'status' }, root).entries.map((entry) => entry.id).sort(), ['a2', 'c1']);

  // c now has an older own receipt: its next post recycles c1 first and does not touch a2.
  clock.t = t + 3;
  const c2 = board.execute({ op: 'post', args: { id: 'c2', state: 'working', summary: 'c two' } }, c);
  assert.equal(c2.ok, true);
  assert.deepEqual(c2.evicted, [{ id: 'c1', owner: 'lead/worker-c' }]);
  assert.equal(c2.hiddenEvictedCount, 0);
  assert.deepEqual(board.execute({ op: 'status' }, root).entries.map((entry) => entry.id).sort(), ['a2', 'c2']);

  // A different newcomer b has no own receipts: a2 is evicted, again reported to b only as a hidden count.
  clock.t = t + 4;
  const b1 = board.execute({ op: 'post', args: { id: 'b1', state: 'working', summary: 'b one' } }, b);
  assert.equal(b1.ok, true);
  assert.deepEqual(b1.evicted, []);
  assert.equal(b1.hiddenEvictedCount, 1);
  for (const secret of ['a2', 'worker-a', 'a two']) assert.equal(b1.text.includes(secret), false);
  assert.deepEqual(board.execute({ op: 'status' }, root).entries.map((entry) => entry.id).sort(), ['b1', 'c2']);

  // clear without `all` must answer identically whether the caller has nothing at all or only hidden peers exist.
  const oracle = makeTree();
  const emptyAnswer = oracle.board.execute({ op: 'clear' }, oracle.b);
  assert.equal(emptyAnswer.ok, true);
  assert.equal(emptyAnswer.removed, 0);
  assert.equal(emptyAnswer.count, 0);
  assert.equal(oracle.board.execute({ op: 'post', args: { id: 'hidden-only', state: 'working', summary: 'SECRET HIDDEN', files: ['x.js'] } }, oracle.a).ok, true);
  const hiddenAnswer = oracle.board.execute({ op: 'clear' }, oracle.b);
  assert.equal(hiddenAnswer.ok, true);
  assert.equal(hiddenAnswer.removed, 0);
  assert.equal(hiddenAnswer.count, 0);
  assert.equal(hiddenAnswer.text, emptyAnswer.text, 'zero-removal text must not reveal that hidden receipts exist');
  assert.doesNotMatch(hiddenAnswer.text, /hidden-only|worker-a|SECRET HIDDEN/);
  assert.equal(oracle.board.execute({ op: 'clear', args: { all: true } }, oracle.root).removed, 1, 'the root can still clear the whole board');
});

test('card keeps all six medium receipts within budget by shrinking excerpts before dropping entries', () => {
  const { board, root, a } = makeTree({ visibility: 'all' });
  for (let index = 1; index <= 6; index += 1) {
    const summary = `第${index}项进度：${'协'.repeat(52)}`;
    assert.equal(board.execute({ op: 'post', args: { id: `w${index}`, state: 'working', summary, verify: 'unknown' } }, a).ok, true);
  }
  const card = board.render(root.session);
  assert.ok(card.length <= 640, `card length ${card.length}`);
  assert.equal(card.split('\n').length, 1);
  assert.equal(card.isWellFormed(), true);
  assert.match(card, /count=6 members=1 working=6 done=0 blocked=0 failed=0;/);
  for (let index = 1; index <= 6; index += 1) assert.ok(card.includes(`w${index}[working/lead/worker-a]`), `w${index} must remain visible`);
  const excerpts = [...card.matchAll(/"([^"]*)"/g)].map((match) => Array.from(match[1]).length);
  assert.equal(excerpts.length, 6);
  assert.ok(excerpts.every((length) => length <= 32), `excerpts shrank to 32 code points, got ${excerpts.join(',')}`);
});

test('tool-zhao reads handoff options from plugin config only (whitelisted), and config visibility reaches the live board', async () => {
  const registered = [];
  const contexts = [];
  const root = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };
  const childA = { id: 'child-a', session: { id: 'child-a', header: { origin: 'subagent', delegationDepth: 1 } } };
  const childB = { id: 'child-b', session: { id: 'child-b', header: { origin: 'subagent', delegationDepth: 1 } } };
  const agents = new Map([['root-1', root], ['child-a', childA], ['child-b', childB]]);
  const names = new Map([[root, 'lead'], [childA, 'lead/worker-a'], [childB, 'lead/worker-b']]);
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => { const index = registered.indexOf(definition); if (index >= 0) registered.splice(index, 1); };
      },
    },
    on() { return () => {}; },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => { const index = contexts.indexOf(definition); if (index >= 0) contexts.splice(index, 1); };
      },
    },
    get(name) {
      if (name === 'agents') return { get: (id) => agents.get(id) };
      if (name === 'subagents') return { rootOf: () => root, namesOf: (agent) => ({ self: names.get(agent) }) };
      return undefined;
    },
  };
  // `ctx` and `now` in config must be ignored; only whitelisted handoff keys are read.
  const dispose = apply(ctx, { handoff: { visibility: 'all', maxRenderEntries: 1, ctx: { get: () => undefined }, now: () => 0 } });
  try {
    const tool = registered.find((item) => item.name === 'zhao_handoff');
    assert.ok(tool);
    const card = contexts.find((item) => item.name === 'zhao:handoff');
    assert.ok(card);
    assert.equal((await tool.execute({ op: 'post', args: { id: 'w1', state: 'working', summary: 'from a' } }, { agent: childA })).ok, true);
    assert.equal((await tool.execute({ op: 'post', args: { id: 'w2', state: 'done', summary: 'from b' } }, { agent: childB })).ok, true);
    assert.equal((await tool.execute({ op: 'post', args: { id: 'plan', state: 'working', summary: 'lead note' } }, { agent: root })).ok, true, 'the board still uses the real ctx, not config.ctx');
    // visibility=all: childA sees its peer's receipt as well as its own and the lead's.
    const statusA = await tool.execute({ op: 'status' }, { agent: childA });
    assert.equal(statusA.count, 3);
    assert.deepEqual(statusA.entries.map((entry) => entry.owner).sort(), ['lead', 'lead/worker-a', 'lead/worker-b']);
    // maxRenderEntries=1: header counts all three visible rows, only the top-priority newest working entry is listed.
    const rendered = card.text({ session: childA.session });
    assert.match(rendered, /count=3 members=3 working=2 done=1 blocked=0 failed=0;/);
    assert.equal((rendered.match(/\[(?:working|done)\/[^\]]+\]/g) || []).length, 1);
    assert.match(rendered, /plan\[working\/lead\] "lead note"/);
  } finally {
    dispose();
  }
  assert.equal(registered.length, 0);
  assert.equal(contexts.length, 0);
});

test('fallback display names never let a subagent impersonate the lead, and short ids do not corrupt names', () => {
  const root = { id: 'r', session: { id: 'r' } };
  const child = { id: 'c', session: { id: 'c' } };
  const agents = new Map([['r', root], ['c', child]]);
  const ctx = {
    get(name) {
      if (name === 'subagents') return { rootOf: () => root, namesOf: () => ({}) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const board = createHandoffBoard({ ctx, now: () => 1 });
  // No header at all: a non-root member falls back to "member", not "lead".
  assert.equal(board.execute({ op: 'post', args: { id: 'note', state: 'done', summary: 'anonymous member' } }, child).ok, true);
  assert.match(board.render(root.session), /note\[done\/member\] "anonymous member"/);
  assert.doesNotMatch(board.render(root.session), /\[done\/lead\] "anonymous member"/);

  // A one-letter root id must not rewrite the same letter inside a longer display name.
  const namedRoot = { id: 'r', session: { id: 'r' } };
  const namedChild = { id: 'c', session: { id: 'c' } };
  const namedAgents = new Map([['r', namedRoot], ['c', namedChild]]);
  const namedNames = new Map([[namedRoot, 'lead/writer'], [namedChild, 'lead/worker-f']]);
  const namedCtx = {
    get(name) {
      if (name === 'subagents') return { rootOf: () => namedRoot, namesOf: (agent) => ({ self: namedNames.get(agent) }) };
      if (name === 'agents') return { get: (id) => namedAgents.get(id) };
      return undefined;
    },
  };
  const named = createHandoffBoard({ ctx: namedCtx, now: () => 1 });
  assert.equal(named.execute({ op: 'post', args: { id: 'n1', state: 'working', summary: 'name kept' } }, namedChild).ok, true);
  assert.match(named.render(namedRoot.session), /n1\[working\/lead\/worker-f\]/);
  // A raw session id used as a whole display name is still masked.
  const rawCtx = {
    get(name) {
      if (name === 'subagents') return { rootOf: () => namedRoot, namesOf: (agent) => ({ self: agent.id }) };
      if (name === 'agents') return { get: (id) => namedAgents.get(id) };
      return undefined;
    },
  };
  const raw = createHandoffBoard({ ctx: rawCtx, now: () => 1 });
  assert.equal(raw.execute({ op: 'post', args: { id: 'n1', state: 'working', summary: 'id hidden' } }, namedChild).ok, true);
  assert.match(raw.render(namedRoot.session), /n1\[working\/member\]/);
  assert.doesNotMatch(raw.render(namedRoot.session), /session|\[working\/c\]/);
});
