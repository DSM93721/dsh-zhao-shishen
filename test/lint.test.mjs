import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkJsSyntax,
  classifyLintKind,
  isCodeFile,
  lintContent,
} from '../lib/lint.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-lint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('lint classifies supported and code files conservatively', () => {
  assert.equal(classifyLintKind('README.md'), 'markdown');
  assert.equal(classifyLintKind('package.json'), 'json');
  assert.equal(classifyLintKind('events.jsonl'), 'jsonl');
  assert.equal(classifyLintKind('lib/a.mjs'), 'js');
  assert.equal(classifyLintKind('lib/a.ts'), 'other');
  assert.equal(isCodeFile('lib/a.ts'), true);
  assert.equal(isCodeFile('docs/a.md'), false);
});

test('JSON and JSONL parsing report structure without echoing file content', () => {
  assert.deepEqual(lintContent('a.json', '{"a":1}').issues, []);
  const badJson = lintContent('a.json', '{"secret":"value",}');
  assert.equal(badJson.issues[0].rule, 'json-parse');
  assert.equal(JSON.stringify(badJson).includes('secret'), false);
  assert.deepEqual(lintContent('a.jsonl', '{"a":1}\n\n{"b":2}\n').issues, []);
  const badLine = lintContent('a.jsonl', '{"a":1}\nnot json\n{"c":3}\n');
  assert.deepEqual(badLine.issues, [{ rule: 'jsonl-parse', line: 2 }]);
});

test('Markdown lint checks local links, fences and ignores examples or external links', (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'target.md'), '# target\n');
  const abs = path.join(dir, 'docs', 'README.md');
  const text = [
    '# Doc',
    '[ok](target.md) [bad](missing.md#part) [web](https://example.com/x) [anchor](#doc)',
    '`[inline](not-a-link.md)`',
    '```md',
    '[fenced](also-not-a-link.md)',
    '```',
    '',
  ].join('\n');
  const result = lintContent('docs/README.md', text, { absPath: abs });
  assert.equal(result.supported, true);
  assert.deepEqual(result.issues, [{ rule: 'broken-link', line: 2, message: 'missing.md' }]);
  const unclosed = lintContent('docs/x.md', 'text\n```js\nconst a = 1;\n', { absPath: abs });
  assert.deepEqual(unclosed.issues, [{ rule: 'unclosed-fence', line: 2 }]);
  const linksSkipped = lintContent('docs/x.md', '[bad](missing.md)\n');
  assert.deepEqual(linksSkipped.issues, []);
});

test('conflict markers and NUL bytes are reported; unsupported files are skipped', () => {
  const conflict = lintContent('a.md', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> branch\n');
  assert.equal(conflict.issues[0].rule, 'conflict-marker');
  assert.equal(conflict.issues[0].line, 1);
  const nul = lintContent('a.json', '{"a":"\u0000"}');
  assert.deepEqual(nul.issues, [{ rule: 'nul-byte' }]);
  const other = lintContent('notes.txt', '<<<<<<< HEAD\n');
  assert.equal(other.supported, false);
  assert.deepEqual(other.issues, []);
});

test('JS lint uses the injected checker and propagates skipped checks', () => {
  const fail = lintContent('lib/a.js', 'const x = ;\n', {
    absPath: '/virtual/a.js',
    syntaxCheck: () => ({ ok: false, line: 1, message: 'Unexpected token ;' }),
  });
  assert.deepEqual(fail.issues, [{ rule: 'js-syntax', line: 1, message: 'Unexpected token ;' }]);
  assert.equal(fail.skipped, false);
  const skipped = lintContent('lib/a.js', 'const x = 1;\n', { absPath: '/virtual/a.js', jsCheck: false });
  assert.equal(skipped.skipped, true);
  assert.deepEqual(skipped.issues, []);
  const threw = lintContent('lib/a.js', 'const x = 1;\n', {
    absPath: '/virtual/a.js',
    syntaxCheck: () => { throw new Error('spawn failed'); },
  });
  assert.equal(threw.skipped, true);
  assert.deepEqual(threw.issues, []);
});

test('checkJsSyntax parses a real file without executing it', (t) => {
  const dir = tempDir(t);
  const good = path.join(dir, 'good.mjs');
  const bad = path.join(dir, 'bad.mjs');
  const executed = path.join(dir, 'executed.txt');
  fs.writeFileSync(good, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(executed)}, 'ran');\n`);
  fs.writeFileSync(bad, 'export const x = ;\n');
  const goodResult = checkJsSyntax(good);
  assert.equal(goodResult.ok, true);
  assert.equal(fs.existsSync(executed), false);
  const badResult = checkJsSyntax(bad);
  assert.equal(badResult.ok, false);
  assert.equal(badResult.line, 1);
  assert.match(badResult.message, /Unexpected token|SyntaxError|syntax/i);
  assert.equal(fs.existsSync(executed), false);
});
