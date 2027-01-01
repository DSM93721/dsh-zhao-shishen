import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  YUANSHEN_PIN,
  YuanshenIdentityError,
  assertYuanshenIdentity,
  resolveYuanshenDir,
  verifyYuanshenContract,
} from '../lib/identity.js';
import { apply as applyTools } from '../lib/index.js';
import { apply as applyEnv } from '../lib/env-context.js';
import { apply as applyWork } from '../lib/work-state.js';
import { apply as applyMetabolism } from '../lib/metabolism-host.js';
import { apply as applyImmune } from '../lib/immune.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = resolveYuanshenDir({ packageDir: path.resolve(here, '..', '..', 'dsh-zhao-agent') });

function copyIdentity(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ['persona.md', 'yuanshen.json']) fs.copyFileSync(path.join(sourceDir, file), path.join(dir, file));
  const contract = () => JSON.parse(fs.readFileSync(path.join(dir, 'yuanshen.json'), 'utf8'));
  const writeContract = (value) => fs.writeFileSync(path.join(dir, 'yuanshen.json'), `${JSON.stringify(value, null, 2)}\n`);
  return { dir, contract, writeContract };
}

function rejectsWith(fn, reason) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof YuanshenIdentityError);
    assert.equal(error.code, 'ZHAO_IDENTITY_INVALID');
    assert.equal(error.reason, reason);
    assert.match(error.message, new RegExp(`ZHAO_IDENTITY_INVALID\\[${reason}\\]`));
    return true;
  });
}

test('frozen generation-2 identity verifies against the real package bytes', () => {
  const result = verifyYuanshenContract();
  assert.equal(result.ok, true);
  assert.equal(result.id, 'zhao');
  assert.equal(result.name, '照');
  assert.equal(result.generation, 2);
  assert.equal(result.frozen, true);
  assert.equal(result.personaSha256, YUANSHEN_PIN.personaSha256);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.values(YUANSHEN_PIN.declares).every((value) => value === false), true);
});

test('env override resolves an intact copied contract without touching the original', (t) => {
  const copy = copyIdentity(t);
  const result = assertYuanshenIdentity({ env: { DSH_ZHAO_YUANSHEN_DIR: copy.dir }, homeDir: path.join(copy.dir, 'no-home') });
  assert.equal(result.packageDir, copy.dir);
  assert.equal(fs.readFileSync(path.join(copy.dir, 'persona.md'), 'utf8'), fs.readFileSync(path.join(sourceDir, 'persona.md'), 'utf8'));
});

test('tampered persona bytes fail even when the contract file is untouched', (t) => {
  const { dir } = copyIdentity(t);
  fs.appendFileSync(path.join(dir, 'persona.md'), ' ');
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'PERSONA_HASH_MISMATCH');
});

test('rewriting both persona and claimed hash still fails the pinned generation-2 identity', (t) => {
  const { dir, contract, writeContract } = copyIdentity(t);
  fs.appendFileSync(path.join(dir, 'persona.md'), ' changed');
  const changed = contract();
  changed.personaSha256 = createHash('sha256').update(fs.readFileSync(path.join(dir, 'persona.md'))).digest('hex');
  writeContract(changed);
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'PIN_PERSONA_HASH');
});

test('identity name, generation, frozen state and assets are pinned', (t) => {
  const cases = [
    ['PIN_NAME', (c) => { c.name = '未央·照'; }],
    ['PIN_GENERATION', (c) => { c.generation = 1; }],
    ['CONTRACT_FROZEN', (c) => { c.frozen = false; }],
    ['CONTRACT_ASSETS', (c) => { c.assets.push('mechanism'); }],
    ['CONTRACT_PERSONA_FILE', (c) => { c.personaFile = '../outside.md'; }],
  ];
  for (const [reason, mutate] of cases) {
    const { dir, contract, writeContract } = copyIdentity(t);
    const changed = contract();
    mutate(changed);
    writeContract(changed);
    rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), reason);
  }
});

test('Yuanshen may not declare tools, mechanisms or an external addressee', (t) => {
  for (const key of Object.keys(YUANSHEN_PIN.declares)) {
    const { dir, contract, writeContract } = copyIdentity(t);
    const changed = contract();
    changed.declares[key] = true;
    writeContract(changed);
    rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'CONTRACT_DECLARES_TRUE');
  }
  const { dir, contract, writeContract } = copyIdentity(t);
  const changed = contract();
  delete changed.declares.modelBinding;
  writeContract(changed);
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'CONTRACT_DECLARES_SHAPE');
});

test('missing or malformed contracts fail closed', (t) => {
  const { dir, contract } = copyIdentity(t);
  const original = contract();
  fs.writeFileSync(path.join(dir, 'yuanshen.json'), '{not-json');
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'CONTRACT_UNREADABLE');
  fs.writeFileSync(path.join(dir, 'yuanshen.json'), `${JSON.stringify([original])}\n`);
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'CONTRACT_SHAPE');
  fs.rmSync(path.join(dir, 'persona.md'));
  fs.copyFileSync(path.join(sourceDir, 'yuanshen.json'), path.join(dir, 'yuanshen.json'));
  rejectsWith(() => verifyYuanshenContract({ packageDir: dir }), 'PERSONA_UNREADABLE');
});

test('every Shishen entrypoint refuses to register anything when identity is invalid', (t) => {
  const { dir } = copyIdentity(t);
  fs.appendFileSync(path.join(dir, 'persona.md'), ' corrupt');
  const previous = process.env.DSH_ZHAO_YUANSHEN_DIR;
  process.env.DSH_ZHAO_YUANSHEN_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ZHAO_YUANSHEN_DIR;
    else process.env.DSH_ZHAO_YUANSHEN_DIR = previous;
  });
  for (const [label, entry] of [
    ['tool-zhao', applyTools],
    ['zhao-env-context', applyEnv],
    ['zhao-work-state', applyWork],
    ['zhao-metabolism', applyMetabolism],
    ['zhao-immune', applyImmune],
  ]) {
    assert.throws(() => entry({}, {}), (error) => {
      assert.equal(error.code, 'ZHAO_IDENTITY_INVALID', label);
      assert.equal(error.reason, 'PERSONA_HASH_MISMATCH', label);
      return true;
    });
  }
});
