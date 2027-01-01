// Deterministic categorical-syllogism checker. It enumerates which of the
// 8 Venn regions are nonempty (256 patterns) rather than a fixed list of
// medieval moods; displayed countermodels use one element per nonempty region.
// `existentialImport` is an explicit, global policy switch:
// false = modern/free logic (empty classes allowed); true = every term denotes
// a nonempty class. Validity is never a claim that the premises are true.

const QUANTIFIERS = Object.freeze({
  all: 'all',
  every: 'all',
  a: 'all',
  no: 'no',
  none: 'no',
  e: 'no',
  some: 'some',
  i: 'some',
  some_not: 'some_not',
  'some not': 'some_not',
  not_all: 'some_not',
  'not all': 'some_not',
  o: 'some_not',
});
const KEYS = new Set(['premises', 'conclusion', 'existentialImport']);
const INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

function termKey(value) {
  // A stable, locale-independent fold for term identity. toLowerCase alone
  // leaves Greek final sigma distinct from sigma; upper-then-lower joins it.
  return value.normalize('NFKC').replace(INVISIBLE_RE, '').replace(/\s+/g, ' ').trim().toUpperCase().toLowerCase();
}

function text(value, where) {
  if (typeof value !== 'string' || !value.replace(INVISIBLE_RE, '').trim()) throw new Error(`${where} must be a non-empty string`);
  const cleaned = value.normalize('NFKC').replace(INVISIBLE_RE, '').trim().replace(/\s+/g, ' ');
  if (cleaned.length > 80) throw new Error(`${where} exceeds 80 characters`);
  if (/[,;{}[\]]/.test(cleaned)) throw new Error(`${where} contains unsupported punctuation`);
  return cleaned;
}

function fromString(statement, where) {
  if (typeof statement !== 'string') throw new Error(`${where} must be a proposition string or object`);
  const s = statement.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const patterns = [
    [/^no\s+(.+?)\s+(?:is|are)\s+(.+?)$/i, 'no'],
    [/^some\s+(.+?)\s+(?:is|are)\s+not\s+(.+?)$/i, 'some_not'],
    [/^some\s+(.+?)\s+(?:is|are)\s+(.+?)$/i, 'some'],
    [/^(?:all|every)\s+(.+?)\s+(?:is|are)\s+(.+?)$/i, 'all'],
  ];
  for (const [pattern, quantifier] of patterns) {
    const hit = pattern.exec(s);
    if (hit) {
      const subject = hit[1].trim();
      const predicate = hit[2].trim();
      if (/\b(?:is|are)\b/i.test(subject) || /\b(?:is|are)\b/i.test(predicate)) {
        throw new Error(`${where}: a term contains "is/are"; use the object form {quantifier,subject,predicate} to avoid ambiguous parsing`);
      }
      if (/^not\b/i.test(subject) || /^not\b/i.test(predicate)) {
        throw new Error(`${where}: a term starts with "not"; use "no"/"some_not" or the object form to state negation unambiguously`);
      }
      return { quantifier, subject, predicate };
    }
  }
  throw new Error(`${where} must look like "all S are P", "no S are P", "some S are P", or "some S are not P"`);
}

function normalizeProposition(value, where) {
  let raw = value;
  if (typeof value === 'string') raw = fromString(value, where);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be a proposition object or string`);
  const extra = Object.keys(raw).filter((key) => !['quantifier', 'subject', 'predicate'].includes(key));
  if (extra.length) throw new Error(`${where} has unknown fields: ${extra.join(', ')}`);
  const quantifier = QUANTIFIERS[String(raw.quantifier ?? '').normalize('NFKC').trim().toLowerCase()];
  if (!quantifier) throw new Error(`${where}.quantifier must be all, no, some, or some_not`);
  return {
    quantifier,
    subject: text(raw.subject, `${where}.subject`),
    predicate: text(raw.predicate, `${where}.predicate`),
  };
}

function formOf(proposition) {
  const { quantifier, subject, predicate } = proposition;
  if (quantifier === 'all') return `All ${subject} are ${predicate}`;
  if (quantifier === 'no') return `No ${subject} are ${predicate}`;
  if (quantifier === 'some') return `Some ${subject} are ${predicate}`;
  return `Some ${subject} are not ${predicate}`;
}

function holds(proposition, mask, bits) {
  const s = bits.get(termKey(proposition.subject));
  const p = bits.get(termKey(proposition.predicate));
  const { quantifier } = proposition;
  if (quantifier === 'all') {
    for (let region = 0; region < 8; region += 1) {
      if ((mask & (1 << region)) && (region & (1 << s)) && !(region & (1 << p))) return false;
    }
    return true;
  }
  if (quantifier === 'no') {
    for (let region = 0; region < 8; region += 1) {
      if ((mask & (1 << region)) && (region & (1 << s)) && (region & (1 << p))) return false;
    }
    return true;
  }
  if (quantifier === 'some') {
    for (let region = 0; region < 8; region += 1) {
      if ((mask & (1 << region)) && (region & (1 << s)) && (region & (1 << p))) return true;
    }
    return false;
  }
  for (let region = 0; region < 8; region += 1) {
    if ((mask & (1 << region)) && (region & (1 << s)) && !(region & (1 << p))) return true;
  }
  return false;
}

function termSet(proposition) {
  return new Set([termKey(proposition.subject), termKey(proposition.predicate)]);
}

function modelOf(mask, terms) {
  const domain = [];
  const extensions = Object.fromEntries(terms.map((term) => [term, []]));
  const keys = terms.map(termKey);
  let next = 1;
  for (let region = 0; region < 8; region += 1) {
    if (!(mask & (1 << region))) continue;
    const element = `u${next}`;
    next += 1;
    domain.push(element);
    for (let i = 0; i < keys.length; i += 1) {
      if (region & (1 << i)) extensions[terms[i]].push(element);
    }
  }
  return { domain, extensions };
}

export function checkSyllogism(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('logic:syllogism args must be an object');
  const unexpected = Object.keys(args).filter((key) => !KEYS.has(key));
  if (unexpected.length) throw new Error('logic:syllogism unknown args: ' + unexpected.join(', '));
  if (!Array.isArray(args.premises) || args.premises.length !== 2) throw new Error('logic:syllogism needs exactly two premises');
  if (args.conclusion === undefined || args.conclusion === null) throw new Error('logic:syllogism needs a conclusion');
  if (typeof args.existentialImport !== 'undefined' && typeof args.existentialImport !== 'boolean') {
    throw new Error('logic:syllogism existentialImport must be boolean');
  }
  const existentialImport = args.existentialImport === true;
  const premises = args.premises.map((entry, index) => normalizeProposition(entry, `premises[${index}]`));
  const conclusion = normalizeProposition(args.conclusion, 'conclusion');
  const labels = new Map();
  for (const proposition of [...premises, conclusion]) {
    for (const term of [proposition.subject, proposition.predicate]) {
      const key = termKey(term);
      if (!labels.has(key)) labels.set(key, term);
    }
  }
  const terms = [...labels.values()];
  if (terms.length !== 3) {
    throw new Error(`logic:syllogism needs exactly three distinct terms; got ${terms.length}: ${terms.join(', ')}`);
  }
  const bits = new Map(terms.map((term, index) => [termKey(term), index]));
  const premiseSets = premises.map(termSet);
  const shared = terms.filter((term) => {
    const key = termKey(term);
    return premiseSets[0].has(key) && premiseSets[1].has(key);
  });
  const structuralNotes = [];
  if (shared.length !== 1) structuralNotes.push('premises do not share exactly one term, so this is not a standard three-term syllogism');
  else {
    const middle = termKey(shared[0]);
    const extremes = terms.map(termKey).filter((term) => term !== middle).sort();
    const conclusionTerms = [...termSet(conclusion)].sort();
    if (JSON.stringify(extremes) !== JSON.stringify(conclusionTerms)) {
      structuralNotes.push('conclusion is not composed of exactly the two non-middle terms');
    }
  }

  let satisfyingRegionPatterns = 0;
  let counterRegionPatterns = 0;
  let firstCountermodel = null;
  for (let mask = 0; mask < 256; mask += 1) {
    if (existentialImport) {
      let allNonempty = true;
      for (let i = 0; i < 3; i += 1) {
        const hasElement = [...Array(8).keys()].some((region) => (mask & (1 << region)) && (region & (1 << i)));
        if (!hasElement) { allNonempty = false; break; }
      }
      if (!allNonempty) continue;
    }
    if (!premises.every((proposition) => holds(proposition, mask, bits))) continue;
    satisfyingRegionPatterns += 1;
    if (!holds(conclusion, mask, bits)) {
      counterRegionPatterns += 1;
      const candidate = {
        ...modelOf(mask, terms),
        falseConclusion: formOf(conclusion),
      };
      // Prefer the most populated witness: an all-empty model is valid under
      // free semantics but poorly illustrates what went wrong.
      if (!firstCountermodel || candidate.domain.length > firstCountermodel.domain.length) firstCountermodel = candidate;
    }
  }

  const normalized = {
    premises: premises.map((proposition) => ({ ...proposition, form: formOf(proposition) })),
    conclusion: { ...conclusion, form: formOf(conclusion) },
  };
  const out = {
    schema: 'dsh.syllogism-check/v1',
    verdict: satisfyingRegionPatterns === 0 ? 'PREMISES-CONTRADICTION' : counterRegionPatterns === 0 ? 'VALID' : 'INVALID',
    valid: satisfyingRegionPatterns === 0 ? null : counterRegionPatterns === 0,
    premisesConsistent: satisfyingRegionPatterns > 0,
    existentialImport,
    terms,
    normalized,
    regionPatternCount: satisfyingRegionPatterns,
    counterRegionPatternCount: counterRegionPatterns,
    entail: satisfyingRegionPatterns === 0 ? 'VACUOUS: premises are unsatisfiable under the stated semantics' : counterRegionPatterns === 0 ? 'VALID' : 'INVALID',
    semantics: 'Classical categorical semantics over three classes; existentialImport=true globally requires every term to be nonempty. This is a coarse policy switch, not a reconstruction of every historical doctrine.',
    counting: 'regionPatternCount counts which of the 8 Venn regions are nonempty (256 possible patterns). Counts include the empty-domain pattern and count the 000 region separately; one-element-per-region witnesses represent a pattern. The displayed countermodel is the largest-domain witness, not a count of all finite models.',
    caveats: [
      'VALID means the conclusion follows from the premises under the stated semantics; it does not make the premises true.',
      'String syntax is a convenience for simple atomic terms; a term containing "is/are" or starting with "not" must use the object form.',
      'The checker does not cover singular predication, modality, tense, mass nouns, anaphora, or quantifier scope.',
    ],
  };
  if (structuralNotes.length) out.structuralNotes = structuralNotes;
  if (firstCountermodel) out.countermodel = firstCountermodel;
  return out;
}
