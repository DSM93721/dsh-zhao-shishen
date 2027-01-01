// Self-contained deterministic verification dispatcher for taihe_check.
// The mathematical and logical kernels are vendored from dsh-superop (MIT,
// see vendor/LICENSE-superop.txt); taihe does not import or require superop.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import * as M from './vendor/mathx.mjs';
import { check as logicCheck } from './vendor/logic.mjs';
import { checkSyllogism } from './syllogism.mjs';
import { checkSubstitution } from './cipher.mjs';
import { check as citeCheck } from './vendor/cite.mjs';
import { check as codeCheck } from './vendor/code.mjs';
import { strictClaimGate as claimGate } from './claim-gate.mjs';
import { audit as riskAudit } from './vendor/risk.mjs';
import { plan as teamPlan } from './vendor/team.mjs';
import { diff as changeDiff, lens as changeLens } from './vendor/change.mjs';
import { checkInference } from '../inference.js';
import { checkNumeric } from './numeric.mjs';

export const VERIFY_OPS = Object.freeze([
  'math:eval', 'math:stats', 'math:unit', 'math:int', 'math:hash', 'math:date',
  'logic:check', 'logic:syllogism', 'cite:check', 'code:check', 'claim:gate', 'risk:audit',
  'team:plan', 'inference:check', 'change:lens', 'change:diff', 'cipher:substitution', 'numeric:check',
]);

const HASH_ALGOS = ['sha256', 'sha512', 'sha1', 'md5'];
const DATE_KEYS = ['iso', 'add', 'tz', 'locale', 'diff'];

function req(args, key, fallback) {
  const value = args?.[key];
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing arg: ${key}`);
  }
  return value;
}

function intOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function intop(args) {
  const op = String(req(args, 'op')).toLowerCase();
  const a = BigInt(req(args, 'a'));
  const b = args.b === undefined || args.b === null ? undefined : BigInt(args.b);
  switch (op) {
    case 'gcd': return M.gcd(a, b).toString();
    case 'lcm': return M.lcm(a, b).toString();
    case 'mod': return M.bmod(a, b).toString();
    case 'fact': return M.fact(Number(a)).toString();
    case 'comb': return M.comb(Number(a), Number(b)).toString();
    case 'perm': {
      const n = Number(a);
      const k = Number(b);
      if (!Number.isInteger(n) || !Number.isInteger(k) || k < 0 || k > n) throw new Error('perm needs integers 0<=k<=n');
      let r = 1n;
      for (let i = 0; i < k; i += 1) r *= BigInt(n - i);
      return r.toString();
    }
    case 'pow': {
      const exponent = BigInt(b);
      let r = 1n;
      let base = a;
      let m = exponent < 0n ? -exponent : exponent;
      while (m > 0n) {
        if (m & 1n) r *= base;
        base *= base;
        m >>= 1n;
      }
      return (exponent < 0n ? 1n : r).toString();
    }
    case 'base': return M.toBase(a, args.base ?? 16);
    case 'frombase': return M.fromBase(String(args.a), args.base ?? 16);
    default: throw new Error('math:int unknown op: ' + op + ' (gcd|lcm|mod|fact|comb|perm|pow|base|frombase)');
  }
}

function dateop(args = {}) {
  const unknown = Object.keys(args).filter((key) => !DATE_KEYS.includes(key));
  if (unknown.length) throw new Error('math:date unknown args: ' + unknown.join(', '));
  if (args.iso === undefined || args.iso === null || args.iso === '') throw new Error('math:date needs iso (e.g. "2026-01-31")');
  let date = new Date(args.iso);
  if (Number.isNaN(+date)) throw new Error('bad date: ' + args.iso);
  if (args.add !== undefined && args.add !== null && args.add !== '') {
    const match = /^([+-]?\d+(?:\.\d+)?)\s*([A-Za-z]+)$/.exec(String(args.add).trim());
    if (!match) throw new Error('bad add spec; use "<number> <unit>" such as "45 d"');
    let seconds;
    try { seconds = Number(M.unit(match[1], match[2], 's').value); }
    catch { throw new Error('math:date unsupported unit: ' + match[2]); }
    date = new Date(+date + seconds * 1000);
  }
  const out = { utc: date.toISOString(), ms: +date };
  if (args.tz) out.local = new Intl.DateTimeFormat(args.locale || 'en-GB', { timeZone: args.tz, dateStyle: 'full', timeStyle: 'long' }).format(date);
  if (args.diff) out.deltaMs = +date - +new Date(args.diff);
  return out;
}

function boundedCiteSource(args) {
  const source = args?.source;
  if (source && typeof source === 'object' && typeof source.path === 'string') {
    const stat = statSync(source.path);
    if (stat.size > 2 * 1024 * 1024) throw new Error('cite:check source file exceeds 2 MiB bound');
  }
  return args;
}

export async function runVerify(op, args = {}) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  switch (op) {
    case 'math:eval':
      return { value: M.toStr(M.evaluate(String(req(a, 'expr'))), intOr(a.dp, 30)) };
    case 'math:stats': {
      if (!Array.isArray(a.xs) || a.xs.length === 0) throw new Error('math:stats needs xs: number[]');
      return M.stats(a.xs.map(String), intOr(a.dp, 12));
    }
    case 'math:unit':
      return M.unit(String(a.qty ?? '1'), String(req(a, 'from')), String(req(a, 'to')));
    case 'math:int':
      return { value: intop(a) };
    case 'math:hash': {
      const algo = String(a.algo || 'sha256').toLowerCase();
      if (!HASH_ALGOS.includes(algo)) throw new Error('math:hash algo must be one of ' + HASH_ALGOS.join('|'));
      return { algo, digest: createHash(algo).update(String(req(a, 'data'))).digest(a.hex === false ? 'base64' : 'hex') };
    }
    case 'math:date':
      return dateop(a);
    case 'logic:check':
      return logicCheck(a);
    case 'logic:syllogism':
      return checkSyllogism(a);
    case 'cite:check':
      return citeCheck(boundedCiteSource(a));
    case 'code:check':
      return codeCheck(a);
    case 'claim:gate':
      return claimGate(a);
    case 'risk:audit':
      return riskAudit(a);
    case 'team:plan':
      return teamPlan(a);
    case 'inference:check':
      return checkInference(a);
    case 'change:lens':
      return changeLens(a);
    case 'change:diff':
      return changeDiff(a);
    case 'cipher:substitution':
      return checkSubstitution(a);
    case 'numeric:check':
      return checkNumeric(a);
    default:
      throw new Error('unknown op: ' + op + '; available: ' + VERIFY_OPS.join(', '));
  }
}
