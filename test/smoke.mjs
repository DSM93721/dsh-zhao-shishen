// Static + lightweight behavior smoke for the 照 · 识神 toolkit package.
// No DSH install, no Host load, no model call, no network.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, name, inject } from '../lib/index.js';
import { CHECK_OPS } from '../lib/schema.js';
import { VERIFY_OPS } from '../lib/taihe/verify/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const read = (file) => fs.readFileSync(path.join(pkgDir, file), 'utf8');
const manifest = JSON.parse(read('package.json'));
const patch = read('cordis.patch.yml');

assert.equal(manifest.name, '@dsm93721/dsh-zhao-shishen');
assert.equal(manifest.version, '0.19.0');
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
assert.equal(manifest.dependencies, undefined);
for (const entry of ['cordis.patch.yml', 'lib', 'skills', 'locale/*.json', 'docs', 'icon.svg', 'CHANGELOG.md']) assert.ok(manifest.files.includes(entry), `files must include ${entry}`);
assert.equal(manifest.exports['./icon'], './icon.svg');
assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');
assert.equal(manifest.exports['./package.json'], './package.json');
assert.equal(manifest.exports['.'], './lib/root.js');
assert.equal(manifest.exports['./identity'], undefined, 'no Yuanshen-reading identity export');
assert.ok(!manifest.files.includes('persona.md'), '识神 package does not own the persona');

// 识神 package registers no global/bundle-level rows. A host preset mounts its
// single root entry; every organ is assembled inside that one plugin.
const yamlBody = patch.split(/\r?\n/).filter((line) => !line.trim().startsWith('#')).join('\n').trim();
assert.equal(yamlBody, '[]', 'cordis.patch.yml must be an empty patch so nothing loads globally');
assert.doesNotMatch(patch, /^-\s+(insert|id:)/m);

for (const id of ['tool-zhao', 'zhao-env-context', 'zhao-work-state', 'zhao-metabolism', 'zhao-immune', 'zhao-sub-sense', 'playbook']) {
  assert.equal(manifest.exports[`./${id}`], undefined, `internal ${id} must not be a public subpath`);
}
assert.ok(fs.existsSync(require.resolve('@dsm93721/dsh-zhao-shishen', { paths: [pkgDir] })), 'the single root entry must resolve');
// Shishen runs independently: none of its entrypoints may read the Yuanshen
// package or require its identity contract before registering.
for (const file of ['lib/root.js', 'lib/index.js', 'lib/env-context.js', 'lib/work-state.js', 'lib/metabolism-host.js', 'lib/immune.js']) {
  const text = read(file);
  assert.doesNotMatch(text, /identity\.js|assertYuanshenIdentity|ZHAO_IDENTITY_INVALID|yuanshen\.json|@dsm93721\/dsh-zhao-agent/, `${file} must not read the Yuanshen package`);
}
// The tool plugin carries no mode identity: no hardcoded preset id anywhere in
// the runtime. Empty preset filters follow whichever mode mounts the root.
for (const file of ['lib/root.js', 'lib/index.js', 'lib/preset.js', 'lib/mirror.js', 'lib/env-context.js', 'lib/work-state.js', 'lib/metabolism-host.js', 'lib/immune.js', 'lib/sub-sense.js', 'lib/vision.js']) {
  const text = read(file);
  assert.doesNotMatch(text, /zhao-yuanshen/, `${file} must not hardcode the Yuanshen mode id`);
}
const skill = read('skills/zhao-playbook/SKILL.md');
assert.match(skill, /^---\nname: zhao-playbook\ndescription: .+\n---\n/);
assert.match(skill, /\[ENV\].*\[WORK\].*\[META\]/s);
assert.match(skill, /\[zhao finish check\]/);
assert.match(skill, /不读取元神/);
for (const tool of ['zhao_check', 'zhao_watch', 'zhao_scar', 'zhao_mirror', 'zhao_claims', 'zhao_handoff']) assert.match(skill, new RegExp(tool));

// Bundle metadata, localized detail documents and artwork.
for (const [locale, expectedTitle] of [['en', 'Zhao · Shishen'], ['zh', '照 · 识神']]) {
  const meta = JSON.parse(read(`locale/${locale}.json`)).meta;
  assert.equal(meta.title, expectedTitle);
  assert.equal(typeof meta.description, 'string');
  assert.ok(meta.description.length > 100);
  assert.ok(meta.description.length <= 900, `${locale} description must stay a short plain-language introduction`);
  assert.match(meta.description, /zhao_check/);
assert.match(meta.description, /0\.19\.0/);
  assert.doesNotMatch(meta.description, /zhao-shishen/);
  assert.match(meta.description, /元神/);
  assert.doesNotMatch(meta.description, /未央|weiyang/i);
  assert.match(meta.detail, /^docs\/PREVIEW(\.zh)?\.md$/);
  const previewDoc = read(meta.detail).trim();
  assert.equal(previewDoc.split(/\r?\n/).length, 1);
  assert.match(previewDoc, /^!\[.+\]\(preview\.svg\)$/);
}

// Human-facing introduction: plain language, complete tool list, no unresolved placeholders.
const readme = read('README.md');
assert.match(readme, /v0\.19\.0/);
assert.match(readme, /\[ENV-SUB\]/);
for (const tool of ['zhao_check', 'zhao_watch', 'zhao_mirror', 'zhao_claims', 'zhao_handoff', 'zhao_scar']) assert.match(readme, new RegExp(tool));
for (const card of ['[ENV]', '[WORK]', '[ANCHOR]', '[META]', '[HANDOFF]']) assert.ok(readme.includes(card), `README must explain ${card}`);
assert.match(readme, /只安装识神不会自动出现任何模式/);
assert.doesNotMatch(readme, /\b(?:TODO|TBD|FIXME)\b/);
const detail = read('docs/DETAIL.md');
assert.match(detail, /299/);
assert.match(detail, /verify-pipeline/);
assert.match(detail, /immune-family/);
assert.match(detail, /immune-shell-sensor/);
assert.match(detail, /immune-shell-mutation/);
assert.match(detail, /v0\.19\.0/);
assert.match(detail, /subagent-sense/);

// Public-release hygiene: shipped text must not contain developer-local absolute paths,
// internal workspace/research references, or real-looking credentials.
const shipped = [];
(function walk(dir, rel) {
  for (const entry of fs.readdirSync(path.join(pkgDir, dir), { withFileTypes: true })) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), nextRel);
    else if (entry.isFile() && /\.(?:md|json|jsonl|mjs|js|cjs|yml|svg)$/.test(entry.name)) shipped.push(nextRel);
  }
})('.', '');
assert.ok(shipped.length > 40, 'hygiene scan should cover lib, skills, docs, locale and tests');
for (const rel of shipped) {
  const text = read(rel);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]Users[\\/]/, `${rel} leaks a user-profile path`);
  assert.doesNotMatch(text, /\/(?:home|Users)\/[A-Za-z0-9._-]+\//, `${rel} leaks a POSIX home path`);
  assert.doesNotMatch(text, /(?:^|[\\/])(?:evolved|research)[\\/]|IMPLEMENTATION_0\.\d|default[-]?workspace/, `${rel} leaks an internal workspace or research reference`);
  assert.doesNotMatch(text, /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{10,}\b|\bsk-[A-Za-z0-9]{16,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, `${rel} looks like it contains a credential`);
}
const icon = read('icon.svg');
const preview = read('docs/preview.svg');
assert.match(icon, /<svg[^>]*width="36"[^>]*height="36"[^>]*viewBox="0 0 36 36"/);
assert.match(preview, /<svg[^>]*width="640"[^>]*height="360"[^>]*viewBox="0 0 640 360"/);
for (const [label, image] of [['icon', icon], ['preview', preview]]) assert.doesNotMatch(image, /<(script|style|text|image|foreignObject)\b/i, `${label} must be self-contained`);

// No Weiyang calls or references in runtime modules.
for (const file of ['lib/root.js', 'lib/index.js', 'lib/mirror.js', 'lib/preset.js', 'lib/immune.js', 'lib/env-context.js', 'lib/work-state.js', 'lib/vision.js', 'lib/metabolism-host.js']) {
  const text = read(file);
  assert.doesNotMatch(text, /weiyang|未央/i, `${file} must not reference old names`);
}

// Offline tool behavior (tool-zhao).
const registered = [];
const ctx = {
  tools: {
    register(definition) {
      registered.push(definition);
      return () => { const index = registered.indexOf(definition); if (index >= 0) registered.splice(index, 1); };
    },
  },
  on() { return () => {}; },
  get() { return undefined; },
};
const dispose = apply(ctx, {});
assert.equal(name, 'tool-zhao');
assert.deepEqual([...inject].sort(), ['systemPrompt', 'tools'], 'tool-zhao must inject systemPrompt for its [ANCHOR] context');
assert.deepEqual(registered.map((entry) => entry.name).sort(), ['zhao_check', 'zhao_claims', 'zhao_handoff', 'zhao_mirror', 'zhao_watch']);
const check = registered.find((entry) => entry.name === 'zhao_check');
assert.equal(check.parameters.properties.op.enum.length, CHECK_OPS.length + VERIFY_OPS.length);
const math = await check.execute({ op: 'math:eval', args: { expr: '2+2' } }, {});
assert.equal(math.ok, true);
assert.equal(math.v.value, '4');
const watch = registered.find((entry) => entry.name === 'zhao_watch');
const watchMap = await watch.execute({ op: 'map' }, {});
assert.equal(watchMap.ok, true);
assert.match(watchMap.text, /zhao_watch/);
const mirror = registered.find((entry) => entry.name === 'zhao_mirror');
const reflected = await mirror.execute({ op: 'reflect', facts: ['fact one'] }, {});
assert.equal(reflected.ok, true);
assert.equal(reflected.persisted, false);
assert.deepEqual(JSON.parse(JSON.stringify(reflected)), reflected, 'reflect output must be lossless JSON');
const emptyFacts = await mirror.execute({ op: 'reflect', facts: [] }, {});
assert.equal(emptyFacts.ok, false);
assert.deepEqual(JSON.parse(JSON.stringify(emptyFacts)), emptyFacts);
const now = await mirror.execute({ op: 'now' }, { agent: { session: { header: { agentPreset: 'zhao-yuanshen', origin: 'smoke' } } } });
assert.equal(now.ok, true);
assert.match(now.text, /zhao-yuanshen/);
assert.doesNotMatch(now.text, /route|model/i);
dispose();
assert.equal(registered.length, 0);
dispose();

console.log('smoke PASS: zhao-shishen v0.19.0 empty patch (no global rows), one zero-config root entry (no Yuanshen read), no hardcoded mode id, self-registered zhao-playbook runtime skill, five tool registrations + check/mirror/watch/claims/handoff basics, metadata/artwork');
