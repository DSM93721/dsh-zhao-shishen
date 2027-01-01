import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkJsSyntax, lintContent } from '../lib/lint.js';
import {
  WEB_OK_TTL_MS,
  WEB_MEMO_TTL_MS,
  noteWebMemo,
  pruneWebMemo,
} from '../lib/web-memo.js';
import {
  apply as applyEnv,
  buildEnvSnapshot,
  createFeedbackState,
  reduceSessionEvent,
} from '../lib/env-context.js';
import {
  apply as applyImmune,
  createImmuneState,
  forgiveScars,
  observeToolResult,
  scarSenseSummary,
} from '../lib/immune.js';
import { registerScarSense, unregisterScarSense } from '../lib/scar-sense.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-senses-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('JS lint accepts either goal for ambiguous .js and still reports real syntax errors', (t) => {
  const dir = tempDir(t);
  const write = (name, text) => {
    const abs = path.join(dir, name);
    fs.writeFileSync(abs, text);
    return abs;
  };
  const esmText = 'export const x = 1;\n';
  const esm = write('esm.js', esmText);
  assert.equal(lintContent('esm.js', esmText, { absPath: esm }).issues.length, 0);
  assert.deepEqual(checkJsSyntax(esm), { ok: true, module: true });
  assert.deepEqual(checkJsSyntax(esm, esmText), { ok: true, module: true });

  const cjsText = 'const a = 1;\nmodule.exports = { a };\n';
  assert.equal(lintContent('cjs.js', cjsText, { absPath: write('cjs.js', cjsText) }).issues.length, 0);

  // Broken under both goals: reported with the module-goal token/line, not skipped.
  const badText = 'const a = 1;\nexport const x = ;\n';
  const bad = write('bad.js', badText);
  const badDirect = checkJsSyntax(bad);
  assert.equal(badDirect.ok, false);
  assert.equal(badDirect.line, 2);
  assert.equal(badDirect.skipped, undefined);
  assert.match(badDirect.message, /Unexpected token/);
  const badLint = lintContent('bad.js', badText, { absPath: bad });
  assert.equal(badLint.skipped, false);
  assert.equal(badLint.issues.length, 1);
  assert.equal(badLint.issues[0].rule, 'js-syntax');
  assert.equal(badLint.issues[0].line, 2);

  // Explicit CommonJS stays strict: ESM syntax in .cjs is a syntax issue.
  const cjsEsm = write('wrong.cjs', esmText);
  const strict = lintContent('wrong.cjs', esmText, { absPath: cjsEsm });
  assert.equal(strict.issues.length, 1);
  assert.equal(strict.issues[0].rule, 'js-syntax');

  // Boundary: only the extension, not package.json, selects strictness. A .js
  // file whose ancestor package.json says commonjs is still accepted when it
  // parses under the module goal (runtime/module-mode compatibility is out of scope).
  const forcedDir = path.join(dir, 'forcecjs');
  fs.mkdirSync(forcedDir);
  fs.writeFileSync(path.join(forcedDir, 'package.json'), '{"type":"commonjs"}\n');
  const forced = path.join(forcedDir, 'x.js');
  fs.writeFileSync(forced, esmText);
  const declared = lintContent('forcecjs/x.js', esmText, { absPath: forced });
  assert.equal(declared.issues.length, 0);
  assert.deepEqual(checkJsSyntax(forced), { ok: true, module: true });

  // The two parse goals always use the on-disk bytes; caller text cannot whitewash a broken file.
  const onDiskBad = write('mismatch.js', badText);
  const mismatched = checkJsSyntax(onDiskBad, 'export const clean = 1;\n');
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.line, 2);
  assert.equal(lintContent('mismatch.js', '', { absPath: onDiskBad }).issues.length, 1);
});

test('web memo: success notes converge quickly while failure notes keep the full TTL', () => {
  const map = new Map();
  const t0 = 10_000_000;
  noteWebMemo(map, 'ok.example', 'ok', { now: t0 });
  noteWebMemo(map, 'fresh.example', 'ok', { now: t0 });
  noteWebMemo(map, 'limited.example', '429', { now: t0 });
  noteWebMemo(map, 'down.example', 'timeout', { now: t0 });
  assert.equal(WEB_OK_TTL_MS, 5 * 60 * 1000);
  assert.equal(WEB_MEMO_TTL_MS, 30 * 60 * 1000);
  assert.deepEqual(map.get('ok.example'), { cls: 'ok', at: t0, count: 1 });

  // 4 minutes later both ok notes are still fresh recency hints; failures remain.
  pruneWebMemo(map, t0 + 4 * 60 * 1000, WEB_MEMO_TTL_MS);
  assert.ok(map.has('ok.example'));
  assert.ok(map.has('fresh.example'));
  // A fresh success at minute 4 refreshes the window.
  noteWebMemo(map, 'ok.example', 'ok', { now: t0 + 4 * 60 * 1000 });
  assert.equal(map.get('ok.example').count, 2);
  // At minute 5:00.001 the unrefreshed success has converged; the refreshed one stays.
  pruneWebMemo(map, t0 + 5 * 60 * 1000 + 1, WEB_MEMO_TTL_MS);
  assert.ok(!map.has('fresh.example'));
  assert.ok(map.has('ok.example'));
  assert.equal(map.get('ok.example').count, 2);
  // Failures are still present at minute 20 and expire only after 30 minutes.
  pruneWebMemo(map, t0 + 20 * 60 * 1000, WEB_MEMO_TTL_MS);
  assert.equal(map.get('limited.example').cls, '429');
  assert.equal(map.get('down.example').cls, 'timeout');
  assert.ok(!map.has('ok.example'));
  pruneWebMemo(map, t0 + 30 * 60 * 1000 + 1, WEB_MEMO_TTL_MS);
  assert.equal(map.size, 0);

  // A later failure replaces an ok note immediately and then persists longer.
  const map2 = new Map();
  noteWebMemo(map2, 'flip.example', 'ok', { now: t0 });
  noteWebMemo(map2, 'flip.example', '403', { now: t0 + 1000 });
  assert.deepEqual(map2.get('flip.example'), { cls: '403', at: t0 + 1000, count: 1 });
  pruneWebMemo(map2, t0 + 10 * 60 * 1000, WEB_MEMO_TTL_MS);
  assert.equal(map2.get('flip.example').cls, '403');
  // Consecutive same-class outcomes still count; a different class resets.
  noteWebMemo(map2, 'flip.example', '403', { now: t0 + 10 * 60 * 1000 });
  assert.equal(map2.get('flip.example').count, 2);
  noteWebMemo(map2, 'flip.example', 'ok', { now: t0 + 10 * 60 * 1000 + 1 });
  assert.equal(map2.get('flip.example').count, 1);
});

test('ENV web line drops an old ok after the short window but keeps a recent failure', () => {
  const realNow = Date.now;
  let now = 50_000_000;
  Date.now = () => now;
  try {
    const state = createFeedbackState();
    const call = (callId, host) => {
      reduceSessionEvent(state, {
        type: 'tool/call',
        data: { callId, name: 'web_fetch', arguments: JSON.stringify({ url: `https://${host}/private?q=secret` }) },
      });
    };
    call('a', 'ok.example');
    reduceSessionEvent(state, { type: 'tool/result', data: { message: { toolCallId: 'a', isError: false, content: 'body' } } });
    call('b', 'limited.example');
    reduceSessionEvent(state, { type: 'tool/result', data: { message: { toolCallId: 'b', isError: true, content: '429 Too Many Requests' } } });
    const session = { id: 'web-aging', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
    const snapshot = () => buildEnvSnapshot({}, session, { network: false, sensors: ['feedback'] }, state, null, false);
    let text = snapshot();
    assert.match(text, /^web=limited\.example:429,ok\.example:ok$/m);
    now += 4 * 60 * 1000;
    text = snapshot();
    assert.match(text, /^web=limited\.example:429,ok\.example:ok$/m);
    now += 60 * 1000 + 1;
    text = snapshot();
    assert.match(text, /^web=limited\.example:429$/m);
    assert.doesNotMatch(text, /ok\.example|private|secret|body/);
    now += 20 * 60 * 1000;
    assert.match(snapshot(), /^web=limited\.example:429$/m);
    now += 6 * 60 * 1000;
    assert.doesNotMatch(snapshot(), /^web=/m);
  } finally {
    Date.now = realNow;
  }
});

function immuneSession() {
  return { id: 'scar-unit', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
}

function immuneExec(session, extra = {}) {
  return {
    name: 'read',
    arguments: { file_path: 'C:\\private\\missing.md', offset: 1, limit: 20, ...extra },
    agent: { id: session.id, session },
  };
}

function immuneFailure() {
  return {
    isError: true,
    error: { message: 'ENOENT: C:\\private\\missing.md', info: { name: 'FsError', code: 'ENOENT' } },
    content: [],
  };
}

test('scar summary only surfaces threshold-reaching scars and carries no arguments or messages', () => {
  let now = 1_000_000;
  const state = createImmuneState({ strikeThreshold: 2, cooldownMs: 60_000, ttlMs: 3_600_000 }, { now: () => now });
  const session = immuneSession();
  const exec = immuneExec(session);
  observeToolResult(state, exec, immuneFailure());
  assert.equal(scarSenseSummary(state, session), undefined);
  observeToolResult(state, exec, immuneFailure());
  const summary = scarSenseSummary(state, session);
  assert.equal(summary.count, 1);
  assert.equal(summary.blocked, 1);
  assert.deepEqual(Object.keys(summary.entries[0]).sort(), ['blocked', 'blockedForSec', 'lastAt', 'strikes', 'tool']);
  assert.equal(summary.entries[0].tool, 'read');
  assert.equal(summary.entries[0].blocked, true);
  assert.equal(summary.entries[0].blockedForSec, 60);
  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /ENOENT|private|missing\.md|[a-f0-9]{64}/);
  // After the cooldown the scar is no longer blocked but is still surfaced as struck.
  now += 60_001;
  const cooled = scarSenseSummary(state, session);
  assert.equal(cooled.blocked, 0);
  assert.equal(cooled.entries[0].blocked, false);
  assert.equal(cooled.entries[0].blockedForSec, 0);
  // Success clears it; after forgive the summary is empty too.
  observeToolResult(state, exec, { isError: false, content: [] });
  assert.equal(scarSenseSummary(state, session), undefined);
  observeToolResult(state, exec, immuneFailure());
  observeToolResult(state, exec, immuneFailure());
  assert.equal(forgiveScars(state, session, { all: true }), 1);
  assert.equal(scarSenseSummary(state, session), undefined);
  // TTL expiry also removes it without any explicit action.
  observeToolResult(state, exec, immuneFailure());
  observeToolResult(state, exec, immuneFailure());
  now += 3_600_001;
  assert.equal(scarSenseSummary(state, session), undefined);
  // Observe mode never blocks but still surfaces struck repeats.
  const observe = createImmuneState({ mode: 'observe', strikeThreshold: 2 }, { now: () => now });
  const s2 = immuneSession();
  const e2 = immuneExec(s2);
  observeToolResult(observe, e2, immuneFailure());
  observeToolResult(observe, e2, immuneFailure());
  const observed = scarSenseSummary(observe, s2);
  assert.equal(observed.count, 1);
  assert.equal(observed.blocked, 0);
  assert.equal(observed.entries[0].blocked, false);
});

test('immune plugin publishes a read-only scar cue to ENV; forgive, success and dispose remove it', async () => {
  const handlers = new Map();
  const registered = [];
  const immuneCtx = {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };
  const contexts = [];
  const envCtx = {
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {};
      },
    },
    on() { return () => {}; },
    get() { return undefined; },
  };
  const disposeImmune = applyImmune(immuneCtx, { presets: ['zhao-yuanshen'], strikeThreshold: 2, cooldownMs: 60_000 });
  const disposeEnv = applyEnv(envCtx, { network: false, presets: ['zhao-yuanshen'], sensors: ['feedback'] });
  const session = { id: 'scar-bridge', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  const exec = immuneExec(session);
  const emitResult = (result) => {
    for (const handler of handlers.get('tools/result') || []) handler(exec, result);
  };
  const card = () => contexts[0].text({ session });
  try {
    emitResult(immuneFailure());
    assert.doesNotMatch(card(), /scar=/);
    emitResult(immuneFailure());
    const blocked = card();
    assert.match(blocked, /^scar=blocked:read\(\d+s\)$/m);
    assert.doesNotMatch(blocked, /ENOENT|private|missing\.md|[a-f0-9]{64}/);

    const scarTool = registered.find((definition) => definition.name === 'zhao_scar');
    const forgiven = await scarTool.execute({ op: 'forgive', args: { all: true } }, exec);
    assert.equal(forgiven.ok, true);
    assert.equal(forgiven.forgiven, 1);
    assert.doesNotMatch(card(), /scar=/);

    emitResult(immuneFailure());
    assert.doesNotMatch(card(), /scar=/);
    emitResult(immuneFailure());
    assert.match(card(), /scar=blocked:read\(/);
    emitResult({ isError: false, content: [] });
    assert.doesNotMatch(card(), /scar=/);

    emitResult(immuneFailure());
    emitResult(immuneFailure());
    assert.match(card(), /scar=blocked:read\(/);
    disposeImmune();
    assert.doesNotMatch(card(), /scar=/);
  } finally {
    disposeImmune();
    disposeEnv();
  }
});

test('ENV scar rendering is bounded, follows the feedback sensor switch and fails open', () => {
  const contextFor = (config) => {
    const contexts = [];
    const dispose = applyEnv({
      systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
      on() { return () => {}; },
      get() { return undefined; },
    }, { network: false, ...config });
    return { definition: contexts[0], dispose };
  };
  const session = { id: 'scar-render', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  registerScarSense(session, () => ({
    count: 3,
    blocked: 1,
    entries: [
      { tool: 'bash', blocked: true, blockedForSec: 87, strikes: 3, lastAt: 3 },
      { tool: 'zhao_check', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 2 },
      { tool: 'read', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 1 },
    ],
  }));
  try {
    const on = contextFor({ sensors: ['feedback'] });
    assert.match(on.definition.text({ session }), /^scar=3\[blocked:bash\(87s\),struck:zhao_check,\+1\]$/m);
    on.dispose();
    const off = contextFor({ sensors: ['plan'] });
    assert.doesNotMatch(off.definition.text({ session }), /scar=/);
    off.dispose();

    // An oversized tool name is clipped; the line stays bounded and sanitized.
    const longSession = { id: 'scar-long', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
    registerScarSense(longSession, () => ({
      count: 1,
      blocked: 1,
      entries: [{ tool: `ev!l ${'x'.repeat(300)}`, blocked: true, blockedForSec: 5, strikes: 2, lastAt: 1 }],
    }));
    const longCtx = contextFor({ sensors: ['feedback'] });
    const longLine = longCtx.definition.text({ session: longSession }).split('\n').find((line) => line.startsWith('scar='));
    assert.ok(longLine);
    assert.ok(longLine.length <= 96);
    assert.match(longLine, /^scar=blocked:ev_l_x+…\(5s\)$/);
    longCtx.dispose();
    unregisterScarSense(longSession);

    // A throwing provider or malformed summary never breaks the ENV card.
    const badSession = { id: 'scar-bad', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
    registerScarSense(badSession, () => { throw new Error('bridge failed'); });
    const badCtx = contextFor({ sensors: ['feedback'] });
    const badText = badCtx.definition.text({ session: badSession });
    assert.match(badText, /^\[ENV\]/);
    assert.doesNotMatch(badText, /scar=|bridge failed/);
    badCtx.dispose();
    unregisterScarSense(badSession);

    // Malformed booleans/seconds from a provider are treated conservatively.
    const oddSession = { id: 'scar-odd', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
    registerScarSense(oddSession, () => ({
      count: 1,
      blocked: 'yes',
      entries: [{ tool: 'bash', blocked: 'yes', blockedForSec: 1e21, strikes: 2, lastAt: 1 }],
    }));
    const oddCtx = contextFor({ sensors: ['feedback'] });
    assert.match(oddCtx.definition.text({ session: oddSession }), /^scar=struck:bash$/m);
    oddCtx.dispose();
    unregisterScarSense(oddSession);
  } finally {
    unregisterScarSense(session);
  }
});

test('scar bridge keeps independent registrations and falls back when the newest is disposed', () => {
  const session = { id: 'scar-stack', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  const first = { count: 1, blocked: 0, entries: [{ tool: 'read', blocked: false, blockedForSec: 0, strikes: 2, lastAt: 1 }] };
  const second = { count: 1, blocked: 1, entries: [{ tool: 'bash', blocked: true, blockedForSec: 9, strikes: 3, lastAt: 2 }] };
  const disposeFirst = registerScarSense(session, () => first);
  const disposeSecond = registerScarSense(session, () => second);
  assert.equal(typeof disposeFirst, 'function');
  assert.equal(typeof disposeSecond, 'function');
  const contexts = [];
  const env = applyEnv({
    systemPrompt: { context(definition) { contexts.push(definition); return () => {}; } },
    on() { return () => {}; },
    get() { return undefined; },
  }, { network: false, sensors: ['feedback'] });
  try {
    assert.match(contexts[0].text({ session }), /^scar=blocked:bash\(9s\)$/m);
    // Disposing the newest falls back to the older still-active provider.
    assert.equal(disposeSecond(), true);
    assert.match(contexts[0].text({ session }), /^scar=struck:read$/m);
    // A provider that throws is skipped in favour of older ones.
    const disposeThrowing = registerScarSense(session, () => { throw new Error('boom'); });
    assert.match(contexts[0].text({ session }), /^scar=struck:read$/m);
    disposeThrowing();
    assert.equal(disposeSecond(), false);
    // Disposing an older registration never removes a newer one.
    const disposeNewest = registerScarSense(session, () => second);
    assert.match(contexts[0].text({ session }), /^scar=blocked:bash\(9s\)$/m);
    assert.equal(disposeFirst(), true);
    assert.match(contexts[0].text({ session }), /^scar=blocked:bash\(9s\)$/m);
    assert.equal(disposeNewest(), true);
    assert.doesNotMatch(contexts[0].text({ session }), /scar=/);
    // Direct unregistration clears every remaining registration for the session.
    registerScarSense(session, () => first);
    registerScarSense(session, () => second);
    assert.equal(unregisterScarSense(session), true);
    assert.doesNotMatch(contexts[0].text({ session }), /scar=/);
  } finally {
    unregisterScarSense(session);
    env();
  }
});
