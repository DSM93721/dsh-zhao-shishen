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
import { YUANSHEN_PIN, verifyYuanshenContract } from '../lib/identity.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const read = (file) => fs.readFileSync(path.join(pkgDir, file), 'utf8');
const manifest = JSON.parse(read('package.json'));
const patch = read('cordis.patch.yml');

assert.equal(manifest.name, '@dsm93721/dsh-zhao-shishen');
assert.equal(manifest.version, '0.3.0');
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
assert.equal(manifest.dependencies, undefined);
for (const entry of ['cordis.patch.yml', 'lib', 'skills', 'locale/*.json', 'docs', 'icon.svg', 'CHANGELOG.md']) assert.ok(manifest.files.includes(entry), `files must include ${entry}`);
assert.equal(manifest.exports['./icon'], './icon.svg');
assert.equal(manifest.exports['./locale/*.json'], './locale/*.json');
assert.equal(manifest.exports['./package.json'], './package.json');
assert.equal(manifest.exports['./identity'], './lib/identity.js');
assert.equal(manifest.exports['./playbook'], './skills/zhao-playbook/SKILL.md');
assert.ok(!manifest.files.includes('persona.md'), '识神 package does not own the persona');

// 识神 package registers no global/bundle-level rows. Its five modules are
// imported as children of the 照识神 preset from the 元神 package.
const yamlBody = patch.split(/\r?\n/).filter((line) => !line.trim().startsWith('#')).join('\n').trim();
assert.equal(yamlBody, '[]', 'cordis.patch.yml must be an empty patch so nothing loads globally');
assert.doesNotMatch(patch, /^-\s+(insert|id:)/m);

const toolEntries = {
  'tool-zhao': './lib/index.js',
  'zhao-env-context': './lib/env-context.js',
  'zhao-work-state': './lib/work-state.js',
  'zhao-metabolism': './lib/metabolism-host.js',
  'zhao-immune': './lib/immune.js',
};
for (const [id, entry] of Object.entries(toolEntries)) {
assert.equal(manifest.exports[`./${id}`], entry);
  assert.ok(fs.existsSync(require.resolve(`@dsm93721/dsh-zhao-shishen/${id}`, { paths: [pkgDir] })), `${id} must resolve`);
}
const identity = verifyYuanshenContract();
assert.equal(identity.ok, true);
assert.equal(identity.name, YUANSHEN_PIN.name);
assert.equal(identity.generation, 2);
assert.equal(identity.personaSha256, '3416d26aa454a6d6074fddbe437abdc1e3baa16afbd6dd683c85c46b74c2a7f7');
const skill = read('skills/zhao-playbook/SKILL.md');
assert.match(skill, /^---\nname: zhao-playbook\ndescription: .+\n---\n/);
assert.match(skill, /\[ENV\].*\[WORK\].*\[META\]/s);
assert.match(skill, /\[zhao finish check\]/);
assert.match(skill, /ZHAO_IDENTITY_INVALID/);
for (const tool of ['zhao_check', 'zhao_watch', 'zhao_scar', 'zhao_mirror']) assert.match(skill, new RegExp(tool));

// Bundle metadata, localized detail documents and artwork.
for (const [locale, expectedTitle] of [['en', 'Zhao · Shishen'], ['zh', '照 · 识神']]) {
  const meta = JSON.parse(read(`locale/${locale}.json`)).meta;
  assert.equal(meta.title, expectedTitle);
  assert.equal(typeof meta.description, 'string');
  assert.ok(meta.description.length > 100);
  assert.match(meta.description, /zhao_check/);
  assert.match(meta.description, /zhao-shishen/);
  assert.doesNotMatch(meta.description, /未央|weiyang/i);
  assert.match(meta.detail, /^docs\/PREVIEW(\.zh)?\.md$/);
  const previewDoc = read(meta.detail).trim();
  assert.equal(previewDoc.split(/\r?\n/).length, 1);
  assert.match(previewDoc, /^!\[.+\]\(preview\.svg\)$/);
}
const icon = read('icon.svg');
const preview = read('docs/preview.svg');
assert.match(icon, /<svg[^>]*width="36"[^>]*height="36"[^>]*viewBox="0 0 36 36"/);
assert.match(preview, /<svg[^>]*width="640"[^>]*height="360"[^>]*viewBox="0 0 640 360"/);
for (const [label, image] of [['icon', icon], ['preview', preview]]) assert.doesNotMatch(image, /<(script|style|text|image|foreignObject)\b/i, `${label} must be self-contained`);

// No Weiyang calls or references in runtime modules.
for (const file of ['lib/index.js', 'lib/identity.js', 'lib/mirror.js', 'lib/preset.js', 'lib/immune.js', 'lib/env-context.js', 'lib/work-state.js', 'lib/vision.js', 'lib/metabolism-host.js']) {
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
assert.deepEqual([...inject].sort(), ['tools']);
assert.deepEqual(registered.map((entry) => entry.name).sort(), ['zhao_check', 'zhao_mirror', 'zhao_watch']);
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
const now = await mirror.execute({ op: 'now' }, { agent: { session: { header: { agentPreset: 'zhao-shishen', origin: 'smoke' } } } });
assert.equal(now.ok, true);
assert.match(now.text, /zhao-shishen/);
assert.doesNotMatch(now.text, /route|model/i);
dispose();
assert.equal(registered.length, 0);
dispose();

console.log('smoke PASS: zhao-shishen v0.3.0 empty patch (no global rows), five module exports, verified generation-2 Yuanshen identity, zhao-playbook skill, three tool registrations + check/mirror/watch basics, metadata/artwork');
