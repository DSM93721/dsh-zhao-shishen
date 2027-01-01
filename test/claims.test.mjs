import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaimBoard } from '../lib/claims.js';

test('zhao_claims records, overturns and renders a bounded session-local anchor', () => {
  let now = 1000;
  const board = createClaimBoard({ now: () => now, maxClaims: 4, ttlMs: 5000 });
  const session = { id: 's1' };
  assert.equal(board.render(session), '');
  let result = board.execute({ op: 'mark', args: { id: 'c1', text: 'A0 has zero modes', status: 'inference' } }, session);
  assert.equal(result.ok, true);
  assert.match(result.text, /recorded, not verified/);
  result = board.execute({ op: 'mark', args: { id: 'c2', text: 'Use compressed K', status: 'team', supersedes: 'c1' } }, session);
  assert.equal(result.ok, true);
  assert.equal(result.entry.supersedes, 'c1');
  const status = board.execute({ op: 'status', args: {} }, session);
  assert.equal(status.entries[0].state, 'overturned');
  assert.equal(status.entries[0].overturnedBy, 'c2');
  const anchor = board.render(session);
  assert.match(anchor, /^\[ANCHOR\] recorded, not verified;/);
  assert.match(anchor, /count=2 active=1 overturned=1; next-expiry≈<1m/);
  assert.match(anchor, /c1\[inference\/overturned→c2\] "A0 has zero modes"/);
  assert.match(anchor, /c2\[team\/active\] "Use compressed K"/);
  result = board.execute({ op: 'resolve', args: { id: 'c1', status: 'source', source: 'paper.pdf p.3' } }, session);
  assert.equal(result.entry.state, 'active');
  assert.equal(result.entry.status, 'source');
  assert.equal(result.entry.overturnedBy, undefined);
  const resolved = board.render(session);
  assert.match(resolved, /count=2 active=2 overturned=0/);
  assert.match(resolved, /c1\[source\/active\] "A0 has zero modes"/);
  assert.doesNotMatch(resolved, /→c2/);
});

test('zhao_claims isolates sessions, expires entries and clears explicitly', () => {
  let now = 1000;
  const board = createClaimBoard({ now: () => now, maxClaims: 3, ttlMs: 100 });
  const a = { id: 'a' };
  const b = { id: 'b' };
  for (let index = 0; index < 5; index += 1) {
    board.execute({ op: 'mark', args: { id: `c${index}`, text: `claim ${index}` } }, a);
  }
  const evicted = board.render(a);
  assert.match(evicted, /count=3 active=3 overturned=0/);
  assert.match(evicted, /evicted=2/);
  assert.match(evicted, /"claim 4"/);
  assert.doesNotMatch(evicted, /c0|c1/);
  assert.equal(board.render(b), '');
  now += 101;
  const expired = board.render(a);
  assert.equal(expired, '[ANCHOR] recorded, not verified; count=0 active=0 expired=3 evicted=2; anchors no longer tracked');
  assert.doesNotMatch(expired, /claim [234]/);
  now += 101;
  assert.equal(board.render(a), '');
  board.execute({ op: 'mark', args: { id: 'x', text: 'x' } }, a);
  const fresh = board.render(a);
  assert.match(fresh, /count=1 active=1 overturned=0/);
  assert.match(fresh, /expired=3 evicted=2/);
  assert.match(fresh, /x\[inference\/active\] "x"/);
  const cleared = board.execute({ op: 'clear', args: {} }, a);
  assert.equal(cleared.cleared, true);
  assert.equal(board.render(a), '');
  const after = board.execute({ op: 'status', args: {} }, a);
  assert.deepEqual(after.entries, []);
  assert.equal(after.expired, 0);
  assert.equal(after.evicted, 0);
});

test('zhao_claims rejects malformed input and reports missing session', () => {
  const board = createClaimBoard();
  const session = { id: 's' };
  assert.equal(board.execute({ op: 'mark', args: { id: 'bad id!', text: 'x' } }, session).ok, false);
  assert.equal(board.execute({ op: 'mark', args: { id: 'x', text: 'x', status: 'verified' } }, session).ok, false);
  assert.equal(board.execute({ op: 'overturn', args: { id: 'missing' } }, session).error, 'ZHAO_CLAIMS_NOT_FOUND');
  assert.equal(board.execute({ op: 'status', args: {} }, undefined).error, 'ZHAO_CLAIMS_NO_SESSION');
  assert.equal(board.execute({ op: 'unknown', args: {} }, session).ok, false);
});
