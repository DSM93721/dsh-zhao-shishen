import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaimBoard } from '../lib/claims.js';

const UNSAFE = /[\p{Cc}\p{Cf}]/u;

function mark(board, session, id, text, extra = {}) {
  const result = board.execute({ op: 'mark', args: { id, text, ...extra } }, session);
  assert.equal(result.ok, true, result.error || result.text);
  return result;
}

test('anchor card is self-describing and sanitizes recorded text to one quoted excerpt', () => {
  const now = 1_000_000;
  const board = createClaimBoard({ now: () => now });
  const session = { id: 's-self' };
  mark(board, session, 'c1', 'Line one\nLine two "quoted" \u001b[31mred\u001b[0m \u200bhidden\u202eRTL \ud83d', { status: 'source' });
  const line = board.render(session);
  assert.match(line, /^\[ANCHOR\] recorded, not verified; count=1 active=1 overturned=0; next-expiry≈60m; /);
  assert.equal(line.includes('\n'), false);
  assert.equal(line.isWellFormed(), true, 'a lone surrogate in recorded text must not leak into the card');
  assert.equal(UNSAFE.test(line), false);
  assert.match(line, /c1\[source\/active\] "Line one Line two 'quoted' red hidden RTL"/);
  assert.equal(line.includes('[31m'), false, 'ANSI CSI sequence should be removed, not left as text');
  assert.equal(line.includes('"quoted"'), false, 'inner double quotes must not break the excerpt delimiter');
  assert.equal(line.includes('\u200b'), false);
  assert.equal(line.includes('\u202e'), false);
  assert.equal(line.includes('\ud83d'), false);
  assert.ok(line.length <= 640);
  const status = board.execute({ op: 'status', args: {} }, session);
  assert.equal(status.text.isWellFormed(), true);
  assert.equal(UNSAFE.test(status.text), false);
  assert.match(status.text, /^zhao_claims（recorded, not verified）：c1\[source\/active\] "Line one Line two 'quoted' red hidden RTL"$/);
  assert.equal(status.entries[0].text.includes('\u200b'), true, 'structured entries keep the registered text for programmatic use');
});

test('long anchor text is excerpted to 48 characters with an ellipsis', () => {
  const board = createClaimBoard({ now: () => 5000 });
  const session = { id: 's-long' };
  const text = 'x'.repeat(100);
  mark(board, session, 'long', text);
  const line = board.render(session);
  assert.match(line, new RegExp(`long\\[inference/active\\] "${'x'.repeat(47)}…"`));
  assert.equal(line.includes('x'.repeat(49)), false);
  assert.equal(line.includes('x'.repeat(48)), false, '48-character excerpt keeps 47 x plus the ellipsis');
  assert.ok(line.length <= 640);
  mark(board, session, 'emoji', '😀'.repeat(60));
  const astral = board.render(session);
  assert.match(astral, new RegExp(`emoji\\[inference/active\\] "${'😀'.repeat(47)}…"`));
  assert.equal(astral.includes('😀'.repeat(48)), false);
  assert.equal(astral.isWellFormed(), true, 'code-point slicing keeps astral characters whole');
  assert.equal(board.execute({ op: 'mark', args: { id: 'emoji240', text: '😀'.repeat(240) } }, session).ok, true, '240 code points are accepted even though they are 480 UTF-16 units');
  const tooLong = board.execute({ op: 'mark', args: { id: 'emoji241', text: '😀'.repeat(241) } }, session);
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error, 'ZHAO_CLAIMS_INVALID_INPUT');
});

test('active anchors are preferred over recent overturned history and overflow stays marked', () => {
  let now = 10_000;
  const board = createClaimBoard({ now: () => now });
  const session = { id: 's-priority' };
  mark(board, session, 'keep', 'Keep me active');
  mark(board, session, 's0', 'Step 0');
  for (let index = 1; index <= 7; index += 1) {
    now += 1;
    mark(board, session, `s${index}`, `Step ${index}`, { supersedes: `s${index - 1}` });
  }
  const line = board.render(session);
  assert.match(line, /^\[ANCHOR\] recorded, not verified; count=9 active=2 overturned=7; /);
  // The oldest trailing-six slice would have dropped `keep`; active priority keeps it.
  assert.match(line, /keep\[inference\/active\] "Keep me active"/);
  assert.match(line, /s7\[inference\/active\] "Step 7"/);
  assert.match(line, /s6\[inference\/overturned→s7\] "Step 6"/);
  assert.doesNotMatch(line, /s0\[|s1\[|s2\[/);
  assert.match(line, / …$/);
  assert.equal((line.match(/\[(?:source|team|inference|unknown)\/(?:active|overturned)/g) || []).length, 6);
  assert.ok(line.length <= 640);
});

test('sliding expiry is visible while others survive and leaves a bounded tombstone when none remain', () => {
  let now = 0;
  const board = createClaimBoard({ now: () => now, maxClaims: 3, ttlMs: 100 });
  const session = { id: 's-expiry' };
  mark(board, session, 'a', 'Anchor A');
  now = 60;
  mark(board, session, 'b', 'Anchor B');
  now = 110;
  const partial = board.render(session);
  assert.match(partial, /^\[ANCHOR\] recorded, not verified; count=1 active=1 overturned=0; next-expiry≈<1m; expired=1; /);
  assert.match(partial, /b\[inference\/active\] "Anchor B"/);
  assert.doesNotMatch(partial, /Anchor A|a\[/);
  now = 160; // b was touched at 60; age exactly ttl is still tracked
  assert.match(board.render(session), /b\[inference\/active\] "Anchor B"/);
  now = 161;
  const gone = board.render(session);
  assert.equal(gone, '[ANCHOR] recorded, not verified; count=0 active=0 expired=2; anchors no longer tracked');
  assert.equal(gone.includes('Anchor'), false, 'tombstone never repeats expired text');
  now = 261; // notice lifetime is min(ttlMs, 5 min) = 100 ms here
  assert.match(board.render(session), /anchors no longer tracked/);
  now = 262;
  assert.equal(board.render(session), '');
  assert.equal(board.render({ id: 'other' }), '');

  let clock = 100_000;
  const wall = createClaimBoard({ now: () => clock });
  const wallSession = { id: 's-clock-skew' };
  mark(wall, wallSession, 'skew', 'Clock skew anchor');
  clock = 50_000; // wall clock moved backwards: lifetime is shown clamped to TTL
  const backwards = wall.render(wallSession);
  assert.match(backwards, /next-expiry≈60m; skew\[inference\/active\] "Clock skew anchor"/);
  clock = 3_700_001; // mark at 100000 + 60 min TTL = 3700000, one ms past expires
  assert.equal(wall.render(wallSession), '[ANCHOR] recorded, not verified; count=0 active=0 expired=1; anchors no longer tracked');
});

test('status reports expired and evicted counts and explicit clear resets them immediately', () => {
  let now = 0;
  const board = createClaimBoard({ now: () => now, maxClaims: 2, ttlMs: 100 });
  const session = { id: 's-status' };
  mark(board, session, 'a', 'A');
  mark(board, session, 'b', 'B');
  mark(board, session, 'c', 'C');
  now = 60;
  mark(board, session, 'd', 'D');
  now = 101;
  const partial = board.execute({ op: 'status', args: {} }, session);
  assert.deepEqual(partial.entries.map((entry) => entry.id), ['d']);
  assert.equal(partial.expired, 1);
  assert.equal(partial.evicted, 2);
  assert.match(partial.text, /^zhao_claims（recorded, not verified）：（已过期 1 条，已淘汰 2 条）d\[inference\/active\] "D"$/);
  now = 162; // d expires; the render below records the release moment
  assert.match(board.render(session), /count=0 active=0 expired=2 evicted=2; anchors no longer tracked/);
  const none = board.execute({ op: 'status', args: {} }, session);
  assert.deepEqual(none.entries, []);
  assert.equal(none.expired, 2);
  assert.equal(none.evicted, 2);
  assert.match(none.text, /没有登记项（已过期 2 条，已淘汰 2 条）/);
  const cleared = board.execute({ op: 'clear', args: {} }, session);
  assert.equal(cleared.cleared, true);
  assert.equal(board.render(session), '');
  const after = board.execute({ op: 'status', args: {} }, session);
  assert.equal(after.expired, 0);
  assert.equal(after.evicted, 0);
  assert.equal(after.text, 'zhao_claims（recorded, not verified）：当前会话没有登记项。');
});

test('resolve and overturn without a valid attribution never leave a stale arrow', () => {
  const now = 20_000;
  const board = createClaimBoard({ now: () => now });
  const session = { id: 's-arrow' };
  mark(board, session, 'c1', 'Original claim', { status: 'source' });
  mark(board, session, 'c2', 'Replacement claim', { status: 'team', supersedes: 'c1' });
  assert.match(board.render(session), /c1\[source\/overturned→c2\] "Original claim"/);

  let result = board.execute({ op: 'resolve', args: { id: 'c1', status: 'inference', source: 'rechecked' } }, session);
  assert.equal(result.entry.state, 'active');
  assert.equal(result.entry.overturnedBy, undefined);
  let line = board.render(session);
  assert.match(line, /count=2 active=2 overturned=0/);
  assert.match(line, /c1\[inference\/active\] "Original claim"/);
  assert.doesNotMatch(line, /→c2/);

  result = board.execute({ op: 'overturn', args: { id: 'c1', reason: 'superseded but unattributed' } }, session);
  assert.equal(result.entry.state, 'overturned');
  assert.equal(result.entry.overturnedBy, undefined);
  line = board.render(session);
  assert.match(line, /c1\[inference\/overturned\] "Original claim"/);
  assert.doesNotMatch(line, /→/);

  result = board.execute({ op: 'overturn', args: { id: 'c1', by: 'c2', reason: 'explicit attribution' } }, session);
  assert.equal(result.entry.overturnedBy, 'c2');
  assert.match(board.render(session), /c1\[inference\/overturned→c2\] "Original claim"/);

  result = board.execute({ op: 'overturn', args: { id: 'c1', by: 'not a valid id' } }, session);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ZHAO_CLAIMS_INVALID_INPUT');
  assert.match(board.render(session), /c1\[inference\/overturned→c2\] "Original claim"/, 'rejected input must not mutate the arrow');

  result = board.execute({ op: 'overturn', args: { id: 'c1', reason: 123 } }, session);
  assert.equal(result.ok, false);
  assert.match(board.render(session), /c1\[inference\/overturned→c2\] "Original claim"/);

  result = board.execute({ op: 'overturn', args: { id: 'c1', by: 'c1' } }, session);
  assert.equal(result.ok, false, 'self-attribution is rejected rather than rendering →self');
  assert.match(board.render(session), /c1\[inference\/overturned→c2\] "Original claim"/);

  result = board.execute({ op: 'overturn', args: { id: 'c1', reason: 'no attribution this time' } }, session);
  assert.equal(result.ok, true);
  assert.equal(result.entry.overturnedBy, undefined);
  assert.match(board.render(session), /c1\[inference\/overturned\] "Original claim"/);
  assert.doesNotMatch(board.render(session), /→/);

  const replacedSession = { id: 's-replace' };
  mark(board, replacedSession, 'a', 'alpha');
  mark(board, replacedSession, 'b', 'beta v1', { supersedes: 'a' });
  assert.match(board.render(replacedSession), /a\[inference\/overturned→b\] "alpha"/);
  const replaced = mark(board, replacedSession, 'b', 'beta v2 rewritten');
  assert.equal(replaced.entry.supersedes, undefined);
  let relation = board.render(replacedSession);
  assert.match(relation, /count=2 active=1 overturned=1/);
  assert.match(relation, /a\[inference\/overturned\] "alpha"/, 'replacement drops the stale inbound arrow');
  assert.match(relation, /b\[inference\/active\] "beta v2 rewritten"/);
  assert.doesNotMatch(relation, /→b/);
  assert.equal(board.execute({ op: 'status', args: {} }, replacedSession).entries.find((entry) => entry.id === 'a').overturnedBy, undefined);
  mark(board, replacedSession, 'b', 'beta v3 reconfirms', { supersedes: 'a' });
  relation = board.render(replacedSession);
  assert.match(relation, /a\[inference\/overturned→b\] "alpha"/, 'an explicit fresh supersedes re-establishes attribution');
  assert.match(relation, /b\[inference\/active\] "beta v3 reconfirms"/);
});

test('eviction drops the least recently touched anchor rather than a just-resolved older key', () => {
  let now = 0;
  const board = createClaimBoard({ now: () => now, maxClaims: 2, ttlMs: 1000 });
  const session = { id: 's-evict-clock' };
  mark(board, session, 'first', 'First anchor');
  now = 10;
  mark(board, session, 'second', 'Second anchor');
  now = 20;
  const resolved = board.execute({ op: 'resolve', args: { id: 'first', status: 'team' } }, session);
  assert.equal(resolved.ok, true);
  now = 30;
  mark(board, session, 'third', 'Third anchor');
  const line = board.render(session);
  assert.match(line, /count=2 active=2 overturned=0/);
  assert.match(line, /evicted=1/);
  assert.match(line, /first\[team\/active\] "First anchor"/, 'recently resolved key survives');
  assert.match(line, /third\[inference\/active\] "Third anchor"/);
  assert.doesNotMatch(line, /second\[|Second anchor/);
  assert.equal(board.execute({ op: 'resolve', args: { id: 'second', status: 'team' } }, session).error, 'ZHAO_CLAIMS_NOT_FOUND');
  const status = board.execute({ op: 'status', args: {} }, session);
  assert.deepEqual(status.entries.map((entry) => entry.id), ['first', 'third']);
  assert.equal(status.evicted, 1);
  assert.match(status.text, /已淘汰 1 条/);
});

test('overturn and resolve refresh the entry lifetime clock', () => {
  let now = 0;
  const board = createClaimBoard({ now: () => now, ttlMs: 100 });
  const session = { id: 's-clock' };
  mark(board, session, 'a', 'Refresh me');
  now = 80;
  board.execute({ op: 'overturn', args: { id: 'a', by: 'b', reason: 'check again' } }, session);
  now = 160; // 160 since mark but only 80 since the overturn
  let line = board.render(session);
  assert.match(line, /count=1 active=0 overturned=1; next-expiry≈<1m; /);
  assert.match(line, /a\[inference\/overturned→b\] "Refresh me"/);
  now = 180;
  board.execute({ op: 'resolve', args: { id: 'a', status: 'team' } }, session);
  now = 250; // 150 since first overturn but 70 since resolve
  line = board.render(session);
  assert.match(line, /count=1 active=1 overturned=0; next-expiry≈<1m; /);
  assert.match(line, /a\[team\/active\] "Refresh me"/);
  now = 281; // 101 since resolve
  assert.match(board.render(session), /^\[ANCHOR\] recorded, not verified; count=0 active=0 expired=1; anchors no longer tracked$/);
});

test('anchor card stays within 640 characters for long ids, arrows and texts', () => {
  const board = createClaimBoard({ now: () => 500_000, maxClaims: 32 });
  const session = { id: 's-wide' };
  const id = (number) => `n${String(number).padStart(2, '0')}_${'x'.repeat(20)}`;
  assert.equal(id(0).length, 24);
  for (let index = 0; index < 32; index += 1) {
    const text = `T${index} "payload" ${'z'.repeat(200)}\u200b\u202e`;
    assert.equal(text.length <= 240, true);
    mark(board, session, id(index), text, index === 0 ? {} : { supersedes: id(index - 1) });
  }
  const line = board.render(session);
  assert.match(line, /^\[ANCHOR\] recorded, not verified; count=32 active=1 overturned=31; next-expiry≈60m; /);
  assert.ok(line.length <= 640, `line length ${line.length}`);
  assert.equal(line.includes('\n'), false);
  assert.equal(UNSAFE.test(line), false);
  assert.match(line, new RegExp(`${id(31)}\\[inference/active\\] "T31 'payload' `));
  assert.match(line, new RegExp(`${id(30)}\\[inference/overturned→${id(31)}\\]`));
  assert.equal(line.includes(`${id(0)}[`), false);
  assert.match(line, / …$/);
  assert.match(line, /…"/, 'long excerpts are ellipsized');
});

test('zero-width-only anchor text renders as a bare tag without empty quotes', () => {
  const board = createClaimBoard({ now: () => 7000 });
  const session = { id: 's-zw' };
  mark(board, session, 'z', '\u200b\u200e\u202e\u2066');
  const line = board.render(session);
  assert.match(line, /^\[ANCHOR\] recorded, not verified; count=1 active=1 overturned=0; next-expiry≈60m; z\[inference\/active\]$/);
  assert.equal(UNSAFE.test(line), false);
  const status = board.execute({ op: 'status', args: {} }, session);
  assert.equal(status.text, 'zhao_claims（recorded, not verified）：z\[inference/active\]');
});
