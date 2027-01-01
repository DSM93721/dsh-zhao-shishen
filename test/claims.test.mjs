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
  assert.match(anchor, /c1\[inference\/overturned→c2\]/);
  assert.match(anchor, /c2\[team\/active\]/);
  result = board.execute({ op: 'resolve', args: { id: 'c1', status: 'source', source: 'paper.pdf p.3' } }, session);
  assert.equal(result.entry.state, 'active');
  assert.equal(result.entry.status, 'source');
});

test('zhao_claims isolates sessions, expires entries and clears explicitly', () => {
  let now = 1000;
  const board = createClaimBoard({ now: () => now, maxClaims: 3, ttlMs: 100 });
  const a = { id: 'a' };
  const b = { id: 'b' };
  for (let index = 0; index < 5; index += 1) {
    board.execute({ op: 'mark', args: { id: `c${index}`, text: `claim ${index}` } }, a);
  }
  assert.match(board.render(a), /count=3/);
  assert.doesNotMatch(board.render(a), /c0|c1/);
  assert.equal(board.render(b), '');
  now += 101;
  assert.equal(board.render(a), '');
  board.execute({ op: 'mark', args: { id: 'x', text: 'x' } }, a);
  const cleared = board.execute({ op: 'clear', args: {} }, a);
  assert.equal(cleared.cleared, true);
  assert.equal(board.render(a), '');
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
