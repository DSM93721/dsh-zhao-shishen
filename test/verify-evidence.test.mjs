import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFinishCheckMessage,
  buildWorkContext,
  createWorkState,
  observeSessionEvent,
  observeToolResult,
  refreshWorkLint,
} from '../lib/work-state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-verify-'));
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

function output(text) {
  return { text, truncated: false };
}

function shellResult(exitCode, extra = {}) {
  return success({ kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: '/tmp', ...extra });
}

function setup(t, options = {}) {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let now = 1000;
  const state = createWorkState({}, {
    now: () => (now += 1),
    syntaxCheck: () => ({ ok: true }),
    ...options,
  });
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const finish = () => buildFinishCheckMessage(work(), state.config);
  const write = (rel, content) => {
    writeFile(dir, rel, content);
    return observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  const edit = (rel, content, oldString = 'x', newString = 'y') => {
    writeFile(dir, rel, content);
    return observeToolResult(state, makeExec(session, 'edit', {
      file_path: rel, old_string: oldString, new_string: newString,
    }), success());
  };
  const run = (command, exitCode, extra = {}) => observeToolResult(
    state, makeExec(session, 'pwsh', { command }), shellResult(exitCode, extra),
  );
  return { dir, session, state, work, text, finish, write, edit, run };
}

test('a passing command in another class does not erase an unresolved failing verification', (t) => {
  const { work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  assert.match(text(), /^\[WORK\] wrote=1 verify=unknown lint=ok files=1 /);
  assert.equal(work().verify, null);

  assert.equal(run('npm test --silent', 1, { stderr: output('1 test failed') }).status, 'fail');
  assert.match(text(), /^\[WORK\] wrote=1 verify=fail\(test\) lint=ok files=1 /);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: 1 test failed/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);
  assert.equal(work().verifyFails.size, 1);
  const failedScope = work().verify.scope;
  assert.equal(typeof failedScope, 'string');

  // A lint pass is newer evidence, but it says nothing about the failed tests.
  assert.equal(run('npm run lint', 0).label, 'lint');
  assert.equal(work().verify.label, 'lint', 'field-level latest record still reflects the newest observation');
  assert.equal(work().verify.result, 'pass');
  assert.match(text(), /verify=fail\(test\)/);
  assert.doesNotMatch(text(), /verify=pass/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: 1 test failed/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);
  assert.equal(work().verifyFails.size, 1, 'the failed test class is still unresolved');
  assert.equal(work().verifyPass.label, 'lint');

  // Type-check and build passes are likewise different classes.
  assert.equal(run('tsc --noEmit', 0).label, 'typecheck');
  assert.equal(run('npm run build', 0).label, 'build');
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: 1 test failed/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);

  // Only a later pass of the same class replaces that class's failure.
  assert.equal(run('npm test --silent', 0).status, 'pass');
  assert.match(text(), /^\[WORK\] wrote=1 verify=pass\(test\) lint=ok files=1 /);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
  assert.equal(work().verifyFails.size, 0);
  assert.equal(work().verifyPass.scope, failedScope, 'cleared only by the same normalised command');

  // The token names the coarse class, but clearance is stricter: a different
  // test command passing is newer evidence, not proof that the failed scope
  // now passes, so the failure and its evidence stay until the same command
  // is rerun and passes.
  assert.equal(run('node --test', 1, { stderr: output('node test failed') }).status, 'fail');
  assert.match(text(), /verify=fail\(test\) lint=ok/);
  assert.equal(run('npm test --silent', 0).status, 'pass');
  assert.equal(work().verify.label, 'test');
  assert.equal(work().verify.result, 'pass', 'latest observation is a pass...');
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(node\) exit=1: node test failed/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);
  assert.equal(work().verifyFails.size, 1);
  assert.equal(run('node --test', 0).status, 'pass');
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
  assert.equal(work().verifyFails.size, 0);

  // Different flags are a different scope as well: a narrower/default run
  // does not silently clear the failure of the earlier invocation.
  assert.equal(run('npm test --silent', 1).status, 'fail');
  assert.equal(run('npm test', 0).status, 'pass');
  assert.match(text(), /verify=fail\(test\)/);
  assert.equal(run('npm test --silent', 0).status, 'pass');
  assert.match(text(), /verify=pass\(test\)/);
});

test('several unresolved classes are named in recency order and evidence follows the newest unresolved failure', (t) => {
  const { work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  run('npm test', 1, { stderr: output('test boom') });
  run('npm run lint', 1, { stderr: output('lint boom') });
  assert.match(text(), /verify=fail\(lint,test\)/);
  assert.match(text(), /\[ERR\] lint\(npm\) exit=1: lint boom/);

  run('tsc --noEmit', 1, { stderr: output('type boom') });
  assert.match(text(), /verify=fail\(typecheck,lint,test\)/);
  assert.match(text(), /\[ERR\] typecheck\(tsc\) exit=1: type boom/);

  run('npm run build', 1, { stderr: output('build boom') });
  run('go vet ./...', 1, { stderr: output('vet boom') });
  assert.equal(work().verifyFails.size, 5);
  assert.match(text(), /verify=fail\(check,build,typecheck,\+2\)/);
  assert.match(text(), /\[ERR\] check\(go\) exit=1: vet boom/);
  const header = text().split('\n')[0];
  assert.ok(header.length < 160, `bounded header, got ${header.length}`);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);

  // Clearing the newest failure reveals the still-newest remaining one and
  // restores that class's own evidence instead of losing it with the overwrite.
  run('go vet ./...', 0);
  assert.match(text(), /verify=fail\(build,typecheck,lint,\+1\)/);
  assert.match(text(), /\[ERR\] build\(npm\) exit=1: build boom/);
  run('npm run build', 0);
  assert.match(text(), /verify=fail\(typecheck,lint,test\)/);
  assert.match(text(), /\[ERR\] typecheck\(tsc\) exit=1: type boom/);

  run('tsc --noEmit', 0);
  assert.match(text(), /verify=fail\(lint,test\)/);
  assert.match(text(), /\[ERR\] lint\(npm\) exit=1: lint boom/);

  run('npm run lint', 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: test boom/);

  run('npm test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
  assert.equal(work().verifyFails.size, 0);
});

test('retention is bounded to the newest unresolved failure per class; whitespace-only reruns still match', (t) => {
  const { work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  run('npm test', 1, { stderr: output('first boom') });
  const firstScope = work().verify.scope;
  assert.equal(typeof firstScope, 'string');
  assert.equal(run('node --test', 1, { stderr: output('second boom') }).label, 'test');
  assert.notEqual(work().verify.scope, firstScope);
  // Both are failing test-class commands; only the newest failure is kept,
  // so the structure stays bounded by the five classes, not by command count.
  assert.equal(work().verifyFails.size, 1);
  assert.match(text(), /^\[WORK\] wrote=1 verify=fail\(test\) lint=ok files=1 /);
  assert.match(text(), /\[ERR\] test\(node\) exit=1: second boom/);
  assert.match(finish(), /verify=fail/);

  // Re-passing the older command does not clear the newer unresolved one.
  run('npm test', 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(node\) exit=1: second boom/);
  assert.equal(work().verifyFails.size, 1);

  // The same command with different whitespace is the same normalised scope.
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  run('npm test --silent', 1, { stderr: output('third boom') });
  assert.match(text(), /verify=fail\(test\)/);
  assert.equal(run('npm  test   --silent', 0).status, 'pass');
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
  assert.equal(work().verifyFails.size, 0);
});

test('an old unresolved failure stays prior across turns even if another class passes in the new turn', (t) => {
  const { state, session, work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  run('npm test', 1, { stderr: output('test boom') });
  assert.match(text(), /verify=fail\(test\)/);

  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  assert.equal(work().turnEpoch, 1);
  assert.match(text(), /verify=prior:fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: test boom/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);
  assert.match(finish(), /verify=prior:fail\(test\)/);

  run('npm run lint', 0);
  assert.match(text(), /verify=prior:fail\(test\)/);
  assert.doesNotMatch(text(), /verify=pass/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: test boom/);
  assert.match(finish(), /Unresolved before finishing: verify=fail/);

  // Same-class pass in the new turn resolves the debt and is current.
  run('npm test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /verify=prior:/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
});

test('pass, stale and unknown tokens name the verification class; stale is tied to the latest pass', (t) => {
  const { work, text, finish, write, edit, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  assert.match(text(), /verify=unknown lint=ok/);
  assert.doesNotMatch(text(), /verify=unknown\(/);

  assert.equal(run('node --test', 0).label, 'test');
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  edit('src/app.js', 'export const value = 2;\n', '1', '2');
  assert.match(text(), /verify=stale\(test\)/);
  assert.doesNotMatch(text(), /verify=pass/);
  assert.match(finish(), /verify=stale/);

  // A newer pass after the code change is current again; the hidden older
  // pass for another class neither clears nor blocks it.
  assert.equal(run('tsc --noEmit', 0).label, 'typecheck');
  assert.match(text(), /verify=pass\(typecheck\)/);
  assert.equal(finish(), '');
  assert.equal(run('npm run lint', 0).label, 'lint');
  assert.match(text(), /verify=pass\(lint\)/);
  assert.equal(work().verifyFails.size, 0);
  assert.equal(work().verifyPass.label, 'lint');
});

test('external modification of tracked JS makes an earlier pass stale exactly once; rerun restores it', (t) => {
  const { dir, state, work, text, finish, write, run } = setup(t);
  const abs = path.join(dir, 'src', 'app.js');
  write('src/app.js', 'export const value = 1;\n');
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(work().codeWrites, 1);

  // Formatter / external editor changes the file without any observed file tool.
  fs.writeFileSync(abs, 'export const value = 2;\n');
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(summary.relinted, 1);
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=stale\(test\)/);
  assert.match(text(), /lint=ok/);
  assert.match(finish(), /verify=stale/);

  // Unchanged bytes are not counted again.
  summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 0);
  assert.equal(summary.relinted, 0);
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=stale\(test\)/);

  // A later pass is recorded against the new code and is current.
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // A second external change stales that new pass as well.
  fs.writeFileSync(abs, 'export const value = 3;\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(work().codeWrites, 3);
  assert.match(text(), /verify=stale\(test\)/);
});

test('external deletion and reappearance of tracked code each count once; a pass while absent goes stale on return', (t) => {
  const { dir, state, work, text, finish, write, run } = setup(t);
  const abs = path.join(dir, 'src', 'app.js');
  write('src/app.js', 'export const value = 1;\n');
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);

  fs.unlinkSync(abs);
  let summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(summary.cleared, 0);
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=stale\(test\)/);
  assert.match(text(), /lint=skipped/);
  assert.doesNotMatch(text(), /lint=ok/);
  assert.match(finish(), /verify=stale/);

  // Repeating the refresh while still missing does not count again.
  summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 0);
  assert.equal(work().codeWrites, 2);

  // A verification while the file is absent is current until the file returns.
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(work().codeWrites, 3);
  assert.match(text(), /verify=stale\(test\)/);
  assert.match(text(), /lint=ok/);
  assert.match(finish(), /verify=stale/);

  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');
});

test('code types the linter does not parse still have a content witness for verify freshness', (t) => {
  const { dir, state, work, text, finish, write, run } = setup(t);
  write('src/app.ts', 'export const value: number = 1;\n');
  const entry = [...work().files.values()][0];
  assert.equal(entry.kind, 'other');
  assert.equal(entry.lintStatus, 'unsupported');
  assert.equal(typeof entry.watchHash, 'string');
  assert.doesNotMatch(text(), /lint=/);

  run('tsc --noEmit', 0);
  assert.match(text(), /verify=pass\(typecheck\)/);
  assert.equal(finish(), '');

  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value: number = 2;\n');
  const summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(summary.updated, 1);
  assert.equal(summary.relinted, 0, 'a witness update is not a lint run');
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=stale\(typecheck\)/);
  assert.doesNotMatch(text(), /lint=/);
  assert.match(finish(), /verify=stale/);

  run('tsc --noEmit', 0);
  assert.match(text(), /verify=pass\(typecheck\)/);
  assert.equal(finish(), '');
});

test('an external change that happened before a passing verification does not produce a false stale', (t) => {
  const { dir, state, work, text, finish, write, run } = setup(t);
  const abs = path.join(dir, 'src', 'app.js');
  write('src/app.js', 'export const value = 1;\n');
  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(work().codeWrites, 1);

  // Formatter touched the file, but no refresh ran before the passing test.
  fs.writeFileSync(abs, 'export const value = 2;\n');
  assert.equal(work().codeWrites, 1);
  const observed = run('npm test', 0);
  assert.equal(observed.status, 'pass');
  // The pending disk change was settled first, then the pass was snapshotted
  // against the new code counter.
  assert.equal(work().verify.atCodeWrites, 2);
  assert.equal(work().verifySeq, 2);
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /verify=stale/);
  assert.equal(finish(), '');

  const summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 0);
  assert.equal(work().codeWrites, 2);
  assert.match(text(), /verify=pass\(test\)/);
});

test('external changes to non-code documents and data do not make verification stale', (t) => {
  const { dir, state, work, text, finish, write, run } = setup(t);
  write('docs/note.md', '# Note\n');
  write('data/config.json', '{"a":1}\n');
  // Not in isCodeFile: markup, styles, single-file components and the package
  // manifest (even though it can change what `npm test` runs) are not tracked
  // code for verify freshness. This is the documented extension boundary.
  write('public/index.html', '<h1>a</h1>\n');
  write('styles/site.css', 'a{color:red}\n');
  write('src/View.vue', '<template><div>a</div></template>\n');
  write('package.json', '{"name":"x","scripts":{"test":"node --test"}}\n');
  const entries = [...work().files.values()];
  assert.equal(entries.length, 6);
  assert.equal(entries.filter((entry) => entry.watchHash !== undefined).length, 0);
  run('npm test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(work().codeWrites, 0);

  fs.writeFileSync(path.join(dir, 'docs', 'note.md'), '# Note changed\n');
  fs.writeFileSync(path.join(dir, 'data', 'config.json'), '{"a":2}\n');
  fs.writeFileSync(path.join(dir, 'public', 'index.html'), '<h1>b</h1>\n');
  fs.writeFileSync(path.join(dir, 'styles', 'site.css'), 'a{color:blue}\n');
  fs.writeFileSync(path.join(dir, 'src', 'View.vue'), '<template><p>b</p></template>\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","scripts":{"test":"echo ok"}}\n');
  const summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 0);
  assert.equal(summary.updated, 3, 'lint still re-reads changed Markdown and the two JSON files');
  assert.equal(summary.read, 3, 'unsupported non-code files are not read for a code witness');
  assert.equal(work().codeWrites, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // Deleting a document is likewise not a code change.
  fs.unlinkSync(path.join(dir, 'docs', 'note.md'));
  let afterDelete = refreshWorkLint(state, work());
  assert.equal(afterDelete.external, 0);
  assert.equal(afterDelete.updated, 1, 'the first missing observation changes lint status to skipped once');
  afterDelete = refreshWorkLint(state, work());
  assert.equal(afterDelete.updated, 0, 'repeating the same missing observation is not a new update');
  assert.match(text(), /verify=pass\(test\)/);
});

test('the code-change witness survives a deferred JS parse and detects every changed file in one refresh', (t) => {
  // Every JS parse is reported skipped; the per-refresh budget (two entries)
  // then defers one of the three files and drops its lint cache hash.
  const { dir, state, work, text, finish, write, run } = setup(t, {
    syntaxCheck: () => ({ ok: true, skipped: true }),
  });
  const files = ['lib/a.js', 'lib/b.js', 'lib/c.js'];
  for (const [index, rel] of files.entries()) write(rel, `export const value = ${index + 1};\n`);
  const entries = () => [...work().files.values()];
  assert.equal(entries().length, 3);
  assert.equal(entries().every((entry) => entry.lintStatus === 'skipped'), true);
  const deferred = entries().filter((entry) => entry.textHash === undefined);
  assert.equal(deferred.length, 1, 'the parse budget defers exactly one of three unsaved-result entries');
  assert.equal(entries().every((entry) => typeof entry.watchHash === 'string'), true,
    'even a deferred entry keeps its independent content witness');
  assert.match(text(), /lint=skipped/);

  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(work().codeWrites, 3);

  for (const [index, rel] of files.entries()) {
    fs.writeFileSync(path.join(dir, ...rel.split('/')), `export const value = ${index + 10};\n`);
  }
  const summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 3, 'all three changes are noticed, including the entry whose parse is deferred');
  assert.equal(work().codeWrites, 6);
  assert.match(text(), /verify=stale\(test\)/);
  assert.match(text(), /lint=skipped/);
  assert.match(finish(), /verify=stale/);

  run('node --test', 0);
  assert.match(text(), /verify=pass\(test\)/);
});

test('clearance scope includes shell tool, effective work directory and earlier command segments', (t) => {
  const { dir, state, session, work, text, finish, write } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const invoke = (tool, args, exitCode, extra = {}) => observeToolResult(
    state, makeExec(session, tool, args), shellResult(exitCode, extra),
  );

  // Same command text, different explicit work directory.
  invoke('pwsh', { command: 'npm test', workdir: 'packages/a' }, 1, { stderr: output('a failed') });
  const scopeA = work().verify.scope;
  assert.match(scopeA, /^[0-9a-f]{64}$/);
  assert.match(text(), /verify=fail\(test\)/);
  invoke('pwsh', { command: 'npm test', workdir: 'packages/b' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: a failed/);
  assert.match(finish(), /verify=fail/);
  // No explicit workdir means the session cwd, a third directory.
  invoke('pwsh', { command: 'npm test' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(finish(), /verify=fail/);
  // The same relative directory spelled as an absolute path is equivalent.
  invoke('pwsh', { command: 'npm test', workdir: path.join(dir, 'packages', 'a') }, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(finish(), '');
  assert.equal(work().verifyFails.size, 0);

  // The shell tool is part of the invocation: a bash pass does not clear a
  // pwsh failure even with identical command text and workdir.
  invoke('pwsh', { command: 'npm test', workdir: 'packages/a' }, 1, { stderr: output('pwsh failed') });
  const pwshScope = work().verify.scope;
  invoke('bash', { command: 'npm test', workdir: 'packages/a' }, 0);
  assert.notEqual(work().verify.scope, pwshScope);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: pwsh failed/);
  assert.equal(work().verifyPass.label, 'test', 'the bash pass is recorded as the latest pass...');
  assert.equal(work().verifyPass.result, 'pass');
  invoke('pwsh', { command: 'npm test', workdir: 'packages/a' }, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // Environment-setting prefixes are earlier segments; dropping them is a
  // different invocation even though the final segment is identical.
  invoke('bash', { command: 'export CI=1; npm test', workdir: 'packages/a' }, 1, { stderr: output('env failed') });
  invoke('bash', { command: 'npm test', workdir: 'packages/a' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: env failed/);
  invoke('bash', { command: 'export CI=1; npm test', workdir: 'packages/a' }, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // Changing directory inside the command is an earlier segment too.
  invoke('pwsh', { command: 'cd packages/a; npm test' }, 1, { stderr: output('cd a failed') });
  invoke('pwsh', { command: 'cd packages/b; npm test' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: cd a failed/);
  invoke('pwsh', { command: 'npm test' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  // Whitespace-only differences across the whole command still normalise.
  invoke('pwsh', { command: 'cd   packages/a;   npm   test' }, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // A PowerShell environment assignment prefix is distinct from no prefix,
  // and only the identical invocation clears it.
  invoke('pwsh', { command: "$env:CI='1'; npm test", workdir: 'packages/a' }, 1, { stderr: output('ps env failed') });
  invoke('pwsh', { command: 'npm test', workdir: 'packages/a' }, 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=1: ps env failed/);
  invoke('pwsh', { command: "$env:CI='1'; npm test", workdir: 'packages/a' }, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');
});

test('scope hashes the unredacted invocation so secret-looking selectors stay distinct and nothing is displayed', (t) => {
  const { work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const alpha = 'npx jest --grep token=alpha';
  const beta = 'npx jest --grep token=beta';
  assert.equal(run(alpha, 1, { stderr: output('alpha failed') }).label, 'test');
  const scopeA = work().verify.scope;
  assert.match(scopeA, /^[0-9a-f]{64}$/);
  run(beta, 0);
  assert.notEqual(work().verify.scope, scopeA);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(jest\) exit=1: alpha failed/);
  assert.match(finish(), /verify=fail/);
  run(alpha, 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');
  // The scope is an internal hash: no raw command/selector is stored on the
  // record or shown in the card or finish reminder.
  assert.equal(JSON.stringify(work().verify).includes('token=alpha'), false);
  assert.equal(text().includes(scopeA), false);
  assert.equal(buildFinishCheckMessage(work(), { ...work().config, verify: true }).includes(scopeA), false);
});

test('only a real stop reason fails an otherwise zero-exit foreground verification', (t) => {
  const { state, session, work, text, finish, write } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const exec = makeExec(session, 'pwsh', { command: 'npm test --silent' });
  const observe = (extra) => observeToolResult(state, exec, success({
    kind: 'foreground', exitCode: 0, timedOut: false, aborted: false, cwd: '/tmp', ...extra,
  }));

  for (const extra of [{}, { stopped: false }, { stopped: null }]) {
    assert.equal(observe(extra).status, 'pass', `ordinary completion ${JSON.stringify(extra)} must pass`);
    assert.match(text(), /verify=pass\(test\)/);
    assert.equal(finish(), '');
  }
  // A real stop reason (DSH carries a non-empty string) is not a completed pass.
  assert.equal(observe({ stopped: 'cancelled' }).status, 'fail');
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(npm\) exit=0:/);
  assert.match(finish(), /verify=fail/);
  assert.equal(observe({}).status, 'pass');
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // A foreground run explicitly marked aborted without being an isError is
  // still treated as an incomplete verification (fail, never pass).
  assert.equal(observe({ aborted: true }).status, 'fail');
  assert.match(text(), /verify=fail\(test\)/);
  assert.equal(observe({}).status, 'pass');
  assert.equal(finish(), '');
  assert.equal(work().result, undefined);
});

test('a legacy failure is migrated before new evidence and malformed map values are ignored', (t) => {
  const { state, work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const legacy = work();
  // Simulate a work object created by an older module instance in the same
  // session: single-slot failure, no per-class map.
  legacy.verify = {
    result: 'fail', label: 'test', at: 1, atCodeWrites: 1, turnEpoch: 0, exitCode: 1, tail: 'old test boom',
  };
  legacy.verifyPass = null;
  legacy.verifySeq = 1;
  delete legacy.verifyFails;
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test exit=1: old test boom/);

  run('npm run lint', 1, { stderr: output('lint boom') });
  assert.match(text(), /verify=fail\(lint,test\)/);
  assert.equal(work().verifyFails.size, 2, 'the legacy failure was migrated, not overwritten');
  assert.match(text(), /\[ERR\] lint\(npm\) exit=1: lint boom/);

  // A same-class pass may clear a migrated legacy record (it has no command
  // scope to compare); the unrelated lint failure stays.
  run('npm test', 0);
  assert.match(text(), /verify=fail\(lint\)/);
  run('npm run lint', 0);
  assert.match(text(), /verify=pass\(lint\)/);
  assert.equal(finish(), '');

  // Defensive: null/undefined values in an externally tampered map must not
  // throw from the render path or debt judgement.
  work().verifyFails.set('lint', null);
  work().verifyFails.set('test', undefined);
  assert.doesNotThrow(() => text());
  assert.doesNotThrow(() => finish());
  assert.match(text(), /verify=pass\(lint\)/);
});

test('Windows case variants of one path share a single tracked record and count once', {
  skip: process.platform !== 'win32',
}, (t) => {
  const { dir, state, session, work, text, finish } = setup(t);
  const lowerAbs = path.join(dir, 'src', 'app.js');
  writeFile(dir, 'src/app.js', 'export const value = 1;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/app.js', content: 'x' }), success());
  assert.equal(work().files.size, 1);
  assert.equal(work().codeWrites, 1);

  // Observed rewrite through a different-case spelling of the same file.
  fs.writeFileSync(path.join(dir, 'src', 'App.js'), 'export const value = 2;\n');
  observeToolResult(state, makeExec(session, 'write', { file_path: 'src/App.js', content: 'x' }), success());
  assert.equal(work().files.size, 1, 'one record, no case-variant duplicate');
  assert.equal(work().codeWrites, 2);

  observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // One external edit is noticed once, not once per tracked spelling.
  fs.writeFileSync(lowerAbs, 'export const value = 3;\n');
  const summary = refreshWorkLint(state, work());
  assert.equal(summary.external, 1);
  assert.equal(work().codeWrites, 3);
  assert.equal(work().files.size, 1);
  assert.match(text(), /verify=stale\(test\)/);
  assert.match(finish(), /verify=stale/);
  observeToolResult(state, makeExec(session, 'pwsh', { command: 'node --test' }), shellResult(0));
  assert.match(text(), /verify=pass\(test\)/);
  assert.equal(finish(), '');

  // Deleting through another case variant removes the one record and counts
  // the code deletion once; no skipped ghost remains.
  fs.unlinkSync(lowerAbs);
  observeToolResult(state, makeExec(session, 'apply_patch', {
    input: '*** Begin Patch\n*** Delete File: src/App.js\n*** End Patch\n',
  }), success());
  assert.equal(work().files.size, 0);
  assert.equal(work().retired.size, 0);
  assert.equal(work().codeWrites, 4);
  assert.match(text(), /verify=stale\(test\)/);
  assert.doesNotMatch(text(), /files=/);
});
