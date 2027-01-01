// Read-only verification of the frozen 照 · 元神 identity contract.
//
// This module belongs to the managed Shishen runtime, but it never writes to
// Yuanshen. It pins the known generation-2 identity so silently rewriting both
// persona and contract and merely claiming another hash still fails closed.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const YUANSHEN_PIN = Object.freeze({
  packageName: '@dsm93721/dsh-zhao-agent',
  id: 'zhao',
  name: '照',
  generation: 2,
  assets: Object.freeze(['persona']),
  frozen: true,
  declares: Object.freeze({
    tools: false,
    hostRows: false,
    memory: false,
    state: false,
    mechanisms: false,
    externalAddressee: false,
    modelBinding: false,
  }),
  personaFile: 'persona.md',
  personaSha256: '3416d26aa454a6d6074fddbe437abdc1e3baa16afbd6dd683c85c46b74c2a7f7',
});

export class YuanshenIdentityError extends Error {
  constructor(reason, message) {
    super(`ZHAO_IDENTITY_INVALID[${reason}]: ${message}`);
    this.name = 'YuanshenIdentityError';
    this.code = 'ZHAO_IDENTITY_INVALID';
    this.reason = reason;
  }
}

const reject = (reason, message) => { throw new YuanshenIdentityError(reason, message); };
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function moduleDir() {
  return path.dirname(fileURLToPath(import.meta.url));
}

/**
 * Locate the installed Yuanshen package without executing its code.
 * Explicit test/integration overrides come first; normal discovery uses Node
 * resolution from the running profile and finally a sibling source checkout.
 */
export function resolveYuanshenDir(options = {}) {
  if (options.packageDir) return path.resolve(options.packageDir);
  const env = options.env ?? process.env;
  if (typeof env.DSH_ZHAO_YUANSHEN_DIR === 'string' && env.DSH_ZHAO_YUANSHEN_DIR.trim()) {
    // An explicit integration/test override is authoritative and fail-closed:
    // a broken target never silently falls back to another installed identity.
    return path.resolve(env.DSH_ZHAO_YUANSHEN_DIR);
  }
  const candidates = [];
  try {
    candidates.push(path.dirname(createRequire(import.meta.url).resolve(`${YUANSHEN_PIN.packageName}/package.json`)));
  } catch { /* package may be linked into a profile rather than resolvable from source */ }
  const profileAnchors = [];
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR.trim()) {
    profileAnchors.push(path.join(env.DSH_PROFILE_DIR, 'package.json'));
  }
  const profilesRoot = path.join(options.homeDir ?? os.homedir(), '.dsh', 'profiles');
  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) profileAnchors.push(path.join(profilesRoot, entry.name, 'package.json'));
    }
  } catch { /* no profile directory on a clean test machine */ }
  const desktopAnchor = path.join(profilesRoot, 'desktop', 'package.json');
  if (!profileAnchors.includes(desktopAnchor)) profileAnchors.push(desktopAnchor);
  for (const anchor of profileAnchors) {
    try {
      const profileRequire = createRequire(anchor);
      candidates.push(path.dirname(profileRequire.resolve(`${YUANSHEN_PIN.packageName}/package.json`)));
    } catch { /* try the next profile */ }
  }
  const siblingRoot = path.resolve(moduleDir(), '..', '..');
  candidates.push(path.join(siblingRoot, 'dsh-zhao-agent'));
  for (const dir of [...new Set(candidates)]) {
    if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'yuanshen.json'))) return dir;
  }
  reject('UNRESOLVED', 'cannot locate the installed Yuanshen identity contract');
}

function sameStringArray(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

/**
 * Verify the public identity contract and the exact persona bytes.
 * Pure read-only operation: no cache, no state, no write, no network.
 */
export function verifyYuanshenContract(options = {}) {
  const pin = options.expected ?? YUANSHEN_PIN;
  const packageDir = resolveYuanshenDir(options);
  const contractPath = path.join(packageDir, 'yuanshen.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  } catch (error) {
    reject('CONTRACT_UNREADABLE', `cannot read ${contractPath}: ${error?.code || error?.message || 'unknown error'}`);
  }
  if (!isRecord(parsed)) reject('CONTRACT_SHAPE', 'yuanshen.json must be a JSON object');

  if (parsed.id !== pin.id) reject('PIN_ID', `expected id ${pin.id}`);
  if (parsed.name !== pin.name) reject('PIN_NAME', `expected name ${pin.name}`);
  if (parsed.generation !== pin.generation) reject('PIN_GENERATION', `expected generation ${pin.generation}`);
  if (!Number.isSafeInteger(parsed.generation)) reject('CONTRACT_GENERATION', 'generation must be a safe integer');
  if (!sameStringArray(parsed.assets, pin.assets)) reject('CONTRACT_ASSETS', 'assets must be exactly [persona]');
  if (parsed.frozen !== pin.frozen) reject('CONTRACT_FROZEN', 'frozen must be true');
  if (!isRecord(parsed.declares)) reject('CONTRACT_DECLARES', 'declares must be an object');
  const expectedDeclares = Object.keys(pin.declares);
  const actualDeclares = Object.keys(parsed.declares);
  if (!sameStringArray([...actualDeclares].sort(), [...expectedDeclares].sort())) {
    reject('CONTRACT_DECLARES_SHAPE', 'declares must contain exactly the seven identity declarations');
  }
  for (const key of expectedDeclares) {
    if (parsed.declares[key] !== false) reject('CONTRACT_DECLARES_TRUE', `Yuanshen may not declare ${key}`);
  }
  if (parsed.personaFile !== pin.personaFile) reject('CONTRACT_PERSONA_FILE', `personaFile must be ${pin.personaFile}`);
  if (parsed.personaSha256 !== pin.personaSha256) reject('PIN_PERSONA_HASH', 'contract hash differs from the pinned generation-2 identity');

  const personaPath = path.join(packageDir, parsed.personaFile);
  let personaBytes;
  try {
    personaBytes = fs.readFileSync(personaPath);
  } catch (error) {
    reject('PERSONA_UNREADABLE', `cannot read ${personaPath}: ${error?.code || error?.message || 'unknown error'}`);
  }
  const actualHash = createHash('sha256').update(personaBytes).digest('hex');
  if (actualHash !== pin.personaSha256) reject('PERSONA_HASH_MISMATCH', 'persona bytes do not match the frozen SHA-256');

  return Object.freeze({
    ok: true,
    id: pin.id,
    name: pin.name,
    generation: pin.generation,
    frozen: true,
    personaSha256: actualHash,
    packageDir,
    contractPath,
    personaPath,
  });
}

/** Runtime gate used by every Shishen entrypoint before registering anything. */
export function assertYuanshenIdentity(options = {}) {
  return verifyYuanshenContract(options);
}
