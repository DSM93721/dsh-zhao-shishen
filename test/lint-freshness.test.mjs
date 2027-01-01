import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  apply,
  buildFinishCheckMessage,
  buildWorkContext,
  createWorkState,
  MAX_JS_CHECKS_PER_REFRESH,
  MAX_RETAINED_DEBT_FILES,
  observeToolResult,
  refreshWorkLint,
} from '../lib/work-state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-fresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeSession(header = {}) {
  return {
    id: 'session-1',
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header },
  };
}

function makeExec(session, tool, args, extra = {}) {
  return { name: tool, arguments: args, agent: { id: session.id, session }, ...extra };
}

function success(value = { ok: true }) {
  return { isError: false, content: [], value };
}

function shellResult(exitCode, extra = {}) {
  return success({ kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: '/tmp', ...extra });
}

function makeApplyContext(dir) {
  const contexts = [];
  const handlers = new Map();
  const ctx = {
    get(service) {
      if (service === 'workingDirectory') return { get: () => dir };
      return undefined;
    },
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {
          const index = contexts.indexOf(definition);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
  };
  const fire = (event, ...args) => {
    for (const handler of handlers.get(event) || []) handler(...args);
  };
  return { ctx, contexts, handlers, fire };
}

test('external link target creation and removal update broken-link lint without rewriting', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  writeFile(dir, 'docs/a.md', '# A\n\nSee [B](b.md).\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/a.md', content: 'x' }), success());
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=1 lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 docs\/a\.md:broken-link:3\(b\.md\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  // The target appears outside write/edit/apply_patch. The source text did not
  // change, but its only issue is no longer true.
  writeFile(dir, 'docs/b.md', '# B\n');
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.relinted, 1);
  assert.match(card(), /^\[WORK\] wrote=1 lint=ok files=1/m);
  assert.doesNotMatch(card(), /\[LINT\]/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');
  assert.equal(work().files.get(path.join(dir, 'docs', 'a.md')).issues.length, 0);

  // The target is removed outside the file tools: the same document is broken
  // again and must not stay at the old lint=ok.
  fs.unlinkSync(path.join(dir, 'docs', 'b.md'));
  summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 0);
  assert.equal(summary.updated, 1);
  assert.match(card(), /^\[WORK\] wrote=1 lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 docs\/a\.md:broken-link:3\(b\.md\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);
});

test('content-addressed refresh notices same-size external corruption and repair of JSON', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const abs = writeFile(dir, 'data/config.json', '{"a":1}\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'data/config.json', content: 'x' }), success());
  assert.match(card(), /^\[WORK\] wrote=1 lint=ok files=1/m);

  // Same byte length as the valid document. Detection must come from content,
  // not from a size or timestamp heuristic.
  fs.writeFileSync(abs, '{"a":?}\n');
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.cleared, 0);
  assert.match(card(), /^\[WORK\] wrote=1 lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 data\/config\.json:json-parse/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  fs.writeFileSync(abs, '{"a":2}\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.cleared, 1);
  assert.match(card(), /^\[WORK\] wrote=1 lint=ok files=1/m);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // A second refresh with no change reads but does not relint.
  summary = refreshWorkLint(state, work());
  assert.equal(summary.read, 1);
  assert.equal(summary.relinted, 0);
  assert.equal(summary.updated, 0);
});

test('JS lint is re-run only when bytes change and uses the new on-disk text', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let calls = 0;
  const seen = [];
  const state = createWorkState({}, {
    now: () => 1000,
    syntaxCheck: (abs, text) => {
      calls += 1;
      seen.push(text);
      return text.includes('BROKEN') ? { ok: false, line: 1, message: 'bad token' } : { ok: true };
    },
  });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const abs = writeFile(dir, 'lib/app.cjs', 'const value = 1;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'lib/app.cjs', content: 'x' }), success());
  assert.equal(calls, 1);
  assert.match(card(), /^\[WORK\] wrote=1 verify=unknown lint=ok files=1/m);

  let summary = refreshWorkLint(state, work());
  assert.equal(summary.read, 1);
  assert.equal(summary.relinted, 0);
  assert.equal(calls, 1, 'unchanged bytes never invoke the syntax checker again');

  fs.writeFileSync(abs, 'BROKEN\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 1);
  assert.equal(calls, 2);
  assert.equal(seen.at(-1), 'BROKEN\n');
  assert.match(card(), /^\[WORK\] wrote=1 verify=unknown lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 lib\/app\.cjs:js-syntax:1\(bad token\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  fs.writeFileSync(abs, 'const value = 2;\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 1);
  assert.equal(calls, 3);
  assert.equal(seen.at(-1), 'const value = 2;\n');
  assert.match(card(), /^\[WORK\] wrote=1 verify=unknown lint=ok files=1/m);
  // verify=unknown remains its own debt for an unverified code write; the lint
  // issue and its [LINT] detail are gone.
  const finish = buildFinishCheckMessage(work(), state.config);
  assert.match(finish, /verify=unknown/);
  assert.doesNotMatch(finish, /lint=issues|\[LINT\]/);
});

test('a later file in the same observed patch satisfies an earlier document link', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000 });
  writeFile(dir, 'docs/a.md', '# A\n\nSee [B](b.md).\n');
  writeFile(dir, 'docs/b.md', '# B\n');
  const patch = [
    '*** Begin Patch',
    '*** Add File: docs/a.md',
    '+# A',
    '+',
    '+See [B](b.md).',
    '*** Add File: docs/b.md',
    '+# B',
    '*** End Patch',
  ].join('\n');
  observeToolResult(state, makeExec(session, 'apply_patch', { input: patch }), success());
  const work = state.sessions.get('session-1');
  assert.equal(work.files.size, 2);
  assert.equal(work.retired.size, 0);
  assert.match(buildWorkContext(work, state.config), /^\[WORK\] wrote=2 lint=ok files=2/m);
  assert.doesNotMatch(buildWorkContext(work, state.config), /\[LINT\]/);
  assert.equal(buildFinishCheckMessage(work, state.config), '');
});

test('lint issues on files pushed out of the recent window remain as debt until rewritten clean', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxFiles: 2 }, { now: () => 1000, syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const write = (rel) => {
    const content = fs.readFileSync(path.join(dir, rel), 'utf8');
    return observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  writeFile(dir, 'docs/one.md', '# One\n[x](missing.md)\n');
  write('docs/one.md');
  writeFile(dir, 'docs/two.md', '# Two\n[y](missing.md)\n');
  write('docs/two.md');
  assert.equal(work().files.size, 2);
  writeFile(dir, 'docs/three.md', '# Three\n');
  write('docs/three.md');

  // one.md rolled out of the two-file recent window, but its issue is still real.
  assert.deepEqual([...work().files.values()].map((file) => file.display), ['docs/two.md', 'docs/three.md']);
  assert.deepEqual([...work().retired.values()].map((file) => file.display), ['docs/one.md']);
  assert.match(card(), /^\[WORK\] wrote=3 lint=issues:2 files=2 recent=docs\/three\.md,docs\/two\.md/m);
  assert.match(card(), /\[LINT\] checked=3 issues=2 docs\/two\.md:broken-link:2\(missing\.md\); docs\/one\.md:broken-link:2\(missing\.md\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:2/);
  assert.match(buildFinishCheckMessage(work(), state.config), /docs\/one\.md:broken-link/);

  // Rewriting the retired file clean resolves its debt even though it was not
  // in the recent window; another issue-bearing file now rolls out instead.
  writeFile(dir, 'docs/one.md', '# One fixed\n');
  write('docs/one.md');
  assert.deepEqual([...work().files.values()].map((file) => file.display), ['docs/three.md', 'docs/one.md']);
  assert.deepEqual([...work().retired.values()].map((file) => file.display), ['docs/two.md']);
  assert.match(card(), /^\[WORK\] wrote=4 lint=issues:1 files=2 recent=docs\/one\.md,docs\/three\.md/m);
  assert.match(card(), /\[LINT\] checked=3 issues=1 docs\/two\.md:broken-link:2\(missing\.md\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  writeFile(dir, 'docs/two.md', '# Two fixed\n');
  write('docs/two.md');
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=5 lint=ok files=2/m);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');
});

test('an observed delete of a retired or visible issue file clears its lint debt', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxFiles: 1 }, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const write = (rel) => {
    const content = fs.readFileSync(path.join(dir, rel), 'utf8');
    observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  writeFile(dir, 'docs/a.md', '# A\n[x](missing.md)\n');
  write('docs/a.md');
  writeFile(dir, 'docs/b.md', '# B\n[y](missing.md)\n');
  write('docs/b.md');
  assert.deepEqual([...work().retired.values()].map((file) => file.display), ['docs/a.md']);
  assert.match(card(), /lint=issues:2 files=1/);

  observeToolResult(state, makeExec(session, 'apply_patch', { input: '*** Begin Patch\n*** Delete File: docs/a.md\n*** End Patch\n' }), success());
  fs.unlinkSync(path.join(dir, 'docs', 'a.md'));
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=2 edited=1 lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 docs\/b\.md:broken-link:2\(missing\.md\)/);

  observeToolResult(state, makeExec(session, 'apply_patch', { input: '*** Begin Patch\n*** Delete File: docs/b.md\n*** End Patch\n' }), success());
  fs.unlinkSync(path.join(dir, 'docs', 'b.md'));
  assert.equal(work().files.size, 0);
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=2 edited=2 check=notrun$/m);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');
});

test('retired lint debt is refreshed from disk and drops out once the file is clean', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxFiles: 1 }, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const write = (rel) => {
    const content = fs.readFileSync(path.join(dir, rel), 'utf8');
    observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  writeFile(dir, 'docs/a.md', '# A\n[x](missing.md)\n');
  write('docs/a.md');
  writeFile(dir, 'docs/b.md', '# B\n');
  write('docs/b.md');
  assert.equal(work().retired.size, 1);
  assert.match(card(), /lint=issues:1 files=1/);

  fs.writeFileSync(path.join(dir, 'docs', 'a.md'), '# A\n[x](b.md)\n');
  const summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 1);
  assert.equal(summary.updated, 1);
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=2 lint=ok files=1/m);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');
});

test('a tracked file that becomes unreadable or oversized is skipped, then re-linted when readable again', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const abs = writeFile(dir, 'docs/bad.md', '# Bad\n[x](missing.md)\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/bad.md', content: 'x' }), success());
  assert.match(card(), /lint=issues:1/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  fs.unlinkSync(abs);
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 1);
  assert.equal(summary.updated, 1);
  assert.match(card(), /^\[WORK\] wrote=1 lint=skipped files=1/m);
  assert.doesNotMatch(card(), /lint=ok|lint=issues|\[LINT\]/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // The file returns externally with a real issue: it is linted again.
  writeFile(dir, 'docs/bad.md', '# Bad again\n[x](missing.md)\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 1);
  assert.match(card(), /^\[WORK\] wrote=1 lint=issues:1 files=1/m);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  // A file that is still readable but beyond maxFileBytes also loses its old
  // verdict instead of continuing to show lint=ok.
  const small = tempDir(t);
  const smallState = createWorkState({ maxFileBytes: 16_384 }, { now: () => 1000 });
  const smallSession = makeSession({ cwd: small });
  writeFile(small, 'docs/note.md', '# Note\n');
  observeToolResult(smallState, makeExec(smallSession, 'write', { file_path: 'docs/note.md', content: 'x' }), success());
  const smallWork = smallState.sessions.get('session-1');
  assert.match(buildWorkContext(smallWork, smallState.config), /lint=ok/);
  fs.writeFileSync(path.join(small, 'docs', 'note.md'), `# Note\n${'x'.repeat(20_000)}\n`);
  refreshWorkLint(smallState, smallWork);
  assert.match(buildWorkContext(smallWork, smallState.config), /lint=skipped/);
  assert.equal(buildFinishCheckMessage(smallWork, smallState.config), '');
});

test('an observed delete of a code file makes a prior passing verification stale; document deletes do not', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000, syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const runTest = () => observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/app.js', content: 'x' }), success());
  assert.match(card(), /verify=unknown/);
  runTest();
  assert.match(card(), /verify=pass/);

  observeToolResult(state, makeExec(session, 'apply_patch', { input: '*** Begin Patch\n*** Delete File: src/app.js\n*** End Patch\n' }), success());
  fs.unlinkSync(path.join(dir, 'src', 'app.js'));
  assert.match(card(), /verify=stale/);
  runTest();
  assert.match(card(), /verify=pass/);

  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/note.md', content: '# N\n' }), success());
  observeToolResult(state, makeExec(session, 'apply_patch', { input: '*** Begin Patch\n*** Delete File: docs/note.md\n*** End Patch\n' }), success());
  assert.match(card(), /verify=pass/);
});

test('apply refreshes lint before the context card and before finish debt is judged', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const { ctx, contexts, fire } = makeApplyContext(dir);
  const dispose = apply(ctx, { presets: ['zhao-yuanshen'] });
  t.after(dispose);
  const definition = contexts.find((item) => item.name === 'zhao:work');
  const steered = [];
  const agent = { id: session.id, session, steer(message) { steered.push(message); } };
  const signal = new AbortController().signal;

  writeFile(dir, 'docs/a.md', '# A\n\nSee [B](b.md).\n');
  fire('tools/result', makeExec(session, 'write', { file_path: 'docs/a.md', content: 'x' }), success());
  assert.match(definition.text({ session }), /lint=issues:1/);

  // Fixed on disk before the turn boundary: finish debt must see the fresh
  // state even if no context card was rendered in between.
  writeFile(dir, 'docs/b.md', '# B\n');
  fire('agent/turn-stopping', { agent, turn: 1, signal });
  assert.equal(steered.length, 0);
  assert.match(definition.text({ session }), /^\[WORK\] wrote=1 lint=ok files=1/m);

  // Broken again on disk: the next context render and finish check both see it.
  fs.unlinkSync(path.join(dir, 'docs', 'b.md'));
  assert.match(definition.text({ session }), /^\[WORK\] wrote=1 lint=issues:1 files=1/m);
  assert.match(definition.text({ session }), /\[LINT\].*docs\/a\.md:broken-link:3\(b\.md\)/);
  fire('agent/turn-stopping', { agent, turn: 2, signal });
  assert.equal(steered.length, 1);
  assert.match(steered[0].content[0].text, /^\[zhao finish check\] Unresolved before finishing: lint=issues:1\./);
  assert.match(steered[0].content[0].text, /docs\/a\.md:broken-link:3\(b\.md\)/);

  // Once repaired externally again, the next boundary is clean.
  writeFile(dir, 'docs/b.md', '# B\n');
  fire('agent/turn-stopping', { agent, turn: 3, signal });
  assert.equal(steered.length, 1);
});

test('retired lint debt retention is bounded by MAX_RETAINED_DEBT_FILES', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxFiles: 1 }, { now: () => 1000, syntaxCheck: () => ({ ok: true }) });
  const total = MAX_RETAINED_DEBT_FILES + 2;
  for (let index = 0; index < total; index += 1) {
    const rel = `docs/f${index}.md`;
    writeFile(dir, rel, `# f${index}\n[x](missing-${index}.md)\n`);
    observeToolResult(state, makeExec(session, 'write', { file_path: rel, content: 'x' }), success());
  }
  const work = state.sessions.get('session-1');
  assert.equal(work.files.size, 1);
  assert.equal(work.retired.size, MAX_RETAINED_DEBT_FILES);
  assert.equal(work.files.has(path.join(dir, `docs/f${total - 1}.md`)), true);
  assert.equal(work.retired.has(path.join(dir, 'docs/f0.md')), false, 'oldest retired record beyond the hard cap is dropped');
  assert.equal(work.retired.has(path.join(dir, 'docs/f1.md')), true);
  const card = buildWorkContext(work, state.config);
  assert.match(card, new RegExp(`^\\[WORK\\] wrote=${total} lint=issues:${MAX_RETAINED_DEBT_FILES + 1} files=1`, 'm'));
  assert.match(buildFinishCheckMessage(work, state.config), new RegExp(`lint=issues:${MAX_RETAINED_DEBT_FILES + 1}`));
});

test('retired debt survives temporary oversize or read failure, re-lints when readable, and clears when the file is gone', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({ maxFiles: 1, maxFileBytes: 16_384 }, { now: () => 1000 });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const write = (rel) => {
    const content = fs.readFileSync(path.join(dir, rel), 'utf8');
    return observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  const bad = '# A\n[x](missing.md)\n';
  const absA = writeFile(dir, 'docs/a.md', bad);
  write('docs/a.md');
  writeFile(dir, 'docs/b.md', '# B\n');
  write('docs/b.md');
  assert.equal(work().retired.size, 1);
  assert.match(card(), /^\[WORK\] wrote=2 lint=issues:1 files=1/m);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  // Temporarily too large: the old issue is no longer confirmable, but the
  // retired record must remain as skipped instead of being forgotten forever.
  fs.writeFileSync(absA, `${bad}${'x'.repeat(20_000)}\n`);
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.cleared, 1);
  assert.equal(summary.deferred, 0);
  assert.equal(work().retired.size, 1);
  assert.equal(work().retired.values().next().value.lintStatus, 'skipped');
  assert.equal(work().retired.values().next().value.textHash, undefined);
  assert.match(card(), /^\[WORK\] wrote=2 lint=partial files=1/m);
  assert.doesNotMatch(card(), /\[LINT\]/);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // Readable again with the real issue: the same retired record is re-linted.
  fs.writeFileSync(absA, bad);
  summary = refreshWorkLint(state, work());
  assert.equal(summary.updated, 1);
  assert.equal(work().retired.size, 1);
  assert.equal(work().retired.values().next().value.lintStatus, 'checked');
  assert.match(card(), /^\[WORK\] wrote=2 lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=2 issues=1 docs\/a\.md:broken-link:2\(missing\.md\)/);
  assert.match(buildFinishCheckMessage(work(), state.config), /lint=issues:1/);

  // A transient I/O error (not "missing") is also kept for a later retry.
  fs.unlinkSync(absA);
  // Real default reader reports "missing": an absent file is not debt.
  summary = refreshWorkLint(state, work());
  assert.equal(work().retired.size, 0);
  assert.match(card(), /^\[WORK\] wrote=2 lint=ok files=1/m);
  assert.equal(buildFinishCheckMessage(work(), state.config), '');

  // Same flow with an injected transient error rather than an absent file.
  const dir2 = tempDir(t);
  const files = new Map();
  let failReadsFor;
  const transient = createWorkState({ maxFiles: 1 }, {
    now: () => 1000,
    syntaxCheck: () => ({ ok: true }),
    readText: (abs) => {
      if (abs === failReadsFor) return { ok: false, reason: 'error' };
      return files.has(abs) ? { ok: true, text: files.get(abs) } : { ok: false, reason: 'missing' };
    },
  });
  const s2 = makeSession({ cwd: dir2 });
  const put = (rel, content) => {
    const abs = path.join(dir2, rel);
    files.set(abs, content);
    observeToolResult(transient, makeExec(s2, 'write', { file_path: rel, content }), success());
    return abs;
  };
  const a2 = put('docs/a.md', bad);
  put('docs/b.md', '# B\n');
  const work2 = transient.sessions.get('session-1');
  assert.equal(work2.retired.size, 1);
  failReadsFor = a2;
  refreshWorkLint(transient, work2);
  assert.equal(work2.retired.size, 1);
  assert.equal(work2.retired.values().next().value.lintStatus, 'skipped');
  failReadsFor = undefined;
  refreshWorkLint(transient, work2);
  assert.equal(work2.retired.size, 1);
  assert.match(buildWorkContext(work2, transient.config), /lint=issues:1/);
});

test('a single refresh runs at most MAX_JS_CHECKS_PER_REFRESH JS parses and deferred entries retry later', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let calls = 0;
  const state = createWorkState({ maxFiles: 4 }, {
    now: () => 1000,
    syntaxCheck: (abs, text) => {
      calls += 1;
      return text.includes('BROKEN') ? { ok: false, line: 1, message: 'bad token' } : { ok: true };
    },
  });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const files = ['a', 'b', 'c', 'd'].map((name) => `lib/${name}.cjs`);
  for (const rel of files) {
    writeFile(dir, rel, 'const value = 1;\n');
    observeToolResult(state, makeExec(session, 'write', { file_path: rel, content: 'x' }), success());
  }
  assert.equal(calls, 4, 'observed writes keep their existing one lint per write');
  assert.match(card(), /lint=ok files=4/);

  // Start this budget check at the head of the tracked order; rotation itself
  // is covered by the following starvation regression.
  work().refreshCursor = 0;
  for (const rel of files) fs.writeFileSync(path.join(dir, rel), 'BROKEN\n');
  let summary = refreshWorkLint(state, work());
  assert.equal(MAX_JS_CHECKS_PER_REFRESH, 2);
  assert.equal(summary.relinted, 2);
  assert.equal(summary.deferred, 2);
  assert.equal(calls, 6);
  const entries = [...work().files.values()];
  assert.deepEqual(entries.map((entry) => entry.lintStatus), ['checked', 'checked', 'skipped', 'skipped']);
  assert.deepEqual(entries.map((entry) => entry.issues.length), [1, 1, 0, 0]);
  assert.equal(entries[2].textHash, undefined);
  assert.equal(entries[3].textHash, undefined);
  assert.match(card(), /^\[WORK\] wrote=4 verify=unknown lint=issues:2 files=4/m);
  assert.match(card(), /\[LINT\] checked=2 issues=2 lib\/a\.cjs:js-syntax:1\(bad token\); lib\/b\.cjs:js-syntax:1\(bad token\)/);
  const finish = buildFinishCheckMessage(work(), state.config);
  assert.match(finish, /lint=issues:2/);
  assert.doesNotMatch(finish, /lint=ok/);

  // Deferred entries are skipped, not cached: the next refresh spends its
  // budget on them and never re-runs the already current first two.
  summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 2);
  assert.equal(summary.deferred, 0);
  assert.equal(calls, 8);
  assert.deepEqual([...work().files.values()].map((entry) => entry.lintStatus), ['checked', 'checked', 'checked', 'checked']);
  assert.match(card(), /lint=issues:4 files=4/);
  assert.match(card(), /\[LINT\] checked=4 issues=4 /);
});

test('a transiently skipped JS syntax check is retried on unchanged bytes', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let calls = 0;
  const state = createWorkState({}, {
    now: () => 1000,
    syntaxCheck: () => {
      calls += 1;
      // First check at write time and the immediate post-write refresh are
      // transiently unable to parse; a later refresh must try again even
      // though the bytes never changed.
      return calls <= 2 ? { ok: true, skipped: true } : { ok: false, line: 2, message: 'still bad' };
    },
  });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  writeFile(dir, 'lib/a.cjs', 'const x = ;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'lib/a.cjs', content: 'x' }), success());
  assert.equal(calls, 2);
  assert.equal(work().files.values().next().value.lintStatus, 'skipped');
  assert.match(card(), /^\[WORK\] wrote=1 verify=unknown lint=skipped files=1/m);
  assert.doesNotMatch(card(), /lint=ok|\[LINT\]/);

  const summary = refreshWorkLint(state, work());
  assert.equal(summary.relinted, 1);
  assert.equal(calls, 3);
  assert.match(card(), /^\[WORK\] wrote=1 verify=unknown lint=issues:1 files=1/m);
  assert.match(card(), /\[LINT\] checked=1 issues=1 lib\/a\.cjs:js-syntax:2\(still bad\)/);
});

test('observed Move retires the source path and invalidates verify when a code file moves out', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const state = createWorkState({}, { now: () => 1000, syntaxCheck: () => ({ ok: true }) });
  const work = () => state.sessions.get('session-1');
  const card = () => buildWorkContext(work(), state.config);
  const move = (from, to) => `*** Begin Patch\n*** Update File: ${from}\n*** Move to: ${to}\n*** End Patch\n`;

  // A clean document Move must not leave the old path as a visible skipped ghost.
  writeFile(dir, 'docs/a.md', '# A\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'docs/a.md', content: 'x' }), success());
  writeFile(dir, 'out/moved.md', '# A\n');
  fs.unlinkSync(path.join(dir, 'docs', 'a.md'));
  assert.equal(observeToolResult(state, makeExec(session, 'apply_patch', { input: move('docs/a.md', 'out/moved.md') }), success()).kind, 'files');
  assert.deepEqual([...work().files.values()].map((file) => file.display), ['out/moved.md']);
  assert.equal(work().files.has(path.join(dir, 'docs', 'a.md')), false);
  assert.match(card(), /^\[WORK\] wrote=1 edited=1 lint=ok files=1 recent=out\/moved\.md/m);
  assert.doesNotMatch(card(), /lint=partial/);

  // Moving a verified code file to a non-code extension removes code from the
  // tree: the old verify=pass must become stale.
  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/app.js', content: 'x' }), success());
  observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  assert.match(card(), /verify=pass/);
  writeFile(dir, 'docs/app.txt', 'export const value = 1;\n');
  fs.unlinkSync(path.join(dir, 'src', 'app.js'));
  observeToolResult(state, makeExec(session, 'apply_patch', { input: move('src/app.js', 'docs/app.txt') }), success());
  assert.equal(work().files.has(path.join(dir, 'src', 'app.js')), false);
  assert.equal(work().files.has(path.join(dir, 'docs', 'app.txt')), true);
  assert.match(card(), /^\[WORK\] wrote=2 edited=2 verify=stale\(test\) .*files=2 recent=docs\/app\.txt,out\/moved\.md/m);
  assert.match(buildFinishCheckMessage(work(), state.config), /verify=stale/);
  observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  assert.match(card(), /verify=pass/);
});

test('refresh rotation keeps persistently skipped JS entries from starving the entries behind them', (t) => {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  const calls = new Map();
  const persistent = new Set(['a.cjs', 'b.cjs']);
  let phase = 'initial';
  const state = createWorkState({ maxFiles: 4 }, {
    now: () => 1000,
    syntaxCheck: (abs, text) => {
      const name = path.basename(abs);
      calls.set(name, (calls.get(name) || 0) + 1);
      // After the external change these two files keep timing out/failing as
      // skipped forever; the other two have a real syntax error to report.
      if (phase === 'changed' && persistent.has(name)) return { ok: true, skipped: true };
      return text.includes('BROKEN') ? { ok: false, line: 1, message: 'bad token' } : { ok: true };
    },
  });
  const work = () => state.sessions.get('session-1');
  const entries = () => new Map([...work().files.values()].map((entry) => [path.basename(entry.abs), entry]));
  const names = ['a', 'b', 'c', 'd'];
  for (const name of names) {
    writeFile(dir, `lib/${name}.cjs`, 'const value = 1;\n');
    observeToolResult(state, makeExec(session, 'write', { file_path: `lib/${name}.cjs`, content: 'x' }), success());
  }
  assert.deepEqual(Object.fromEntries(calls), { 'a.cjs': 1, 'b.cjs': 1, 'c.cjs': 1, 'd.cjs': 1 });
  phase = 'changed';
  for (const name of names) fs.writeFileSync(path.join(dir, `lib/${name}.cjs`), 'BROKEN\n');

  let rounds = 0;
  while (rounds < 6) {
    const byName = entries();
    if (byName.get('c.cjs').issues.length > 0 && byName.get('d.cjs').issues.length > 0) break;
    refreshWorkLint(state, work());
    rounds += 1;
  }
  const byName = entries();
  assert.ok(rounds <= 4, `later entries must be reached within a few rotated refreshes (took ${rounds})`);
  assert.equal(byName.get('c.cjs').lintStatus, 'checked');
  assert.equal(byName.get('c.cjs').issues.length, 1);
  assert.equal(byName.get('d.cjs').lintStatus, 'checked');
  assert.equal(byName.get('d.cjs').issues.length, 1);
  assert.equal(byName.get('a.cjs').lintStatus, 'skipped');
  assert.equal(byName.get('b.cjs').lintStatus, 'skipped');
  assert.ok(calls.get('c.cjs') >= 2, 'c was retried after the initial write');
  assert.ok(calls.get('d.cjs') >= 2, 'd was retried after the initial write');
  assert.ok(calls.get('a.cjs') >= 2 && calls.get('b.cjs') >= 2, 'persistent entries were still retried in rotation');
  assert.match(buildWorkContext(work(), state.config), /^\[WORK\] wrote=4 verify=unknown lint=issues:2 files=4/m);
});
