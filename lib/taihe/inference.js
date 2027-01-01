// Formal inference (anumāna) checker retained for `zhao_check`'s
// `inference:check` op. It checks only the shape of the supplied reason,
// pervasion claims and examples; it does not establish truth, validate sources
// or judge the tradition behind them.

const MAX_EXAMPLES = 200;

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalized(value) {
  return String(value).trim().normalize('NFKC').toLowerCase();
}

function checkExample(raw, index, defects) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    defects.push(`examples[${index}] must be an object {case, hasHetu, hasSadhya}`);
    return null;
  }
  const name = hasText(raw.case) ? raw.case.trim() : '';
  if (!name) defects.push(`examples[${index}].case is required`);
  if (typeof raw.hasHetu !== 'boolean') defects.push(`examples[${index}].hasHetu must be boolean`);
  if (typeof raw.hasSadhya !== 'boolean') defects.push(`examples[${index}].hasSadhya must be boolean`);
  if (!name || typeof raw.hasHetu !== 'boolean' || typeof raw.hasSadhya !== 'boolean') return null;
  return { case: name, hasHetu: raw.hasHetu, hasSadhya: raw.hasSadhya };
}

export function checkInference(input) {
  const a = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const defects = [];

  if (!hasText(a.subject)) defects.push('subject is required');
  if (!hasText(a.sadhya)) defects.push('sadhya is required');
  if (!hasText(a.hetu)) defects.push('hetu is required');
  if (hasText(a.subject) && hasText(a.sadhya) && normalized(a.subject) === normalized(a.sadhya)) {
    defects.push('subject and sadhya are the same; the thesis is not distinguishable');
  }
  if (hasText(a.hetu) && (normalized(a.hetu) === normalized(a.subject) || normalized(a.hetu) === normalized(a.sadhya))) {
    defects.push('hetu must be distinguishable from subject and sadhya');
  }
  if (a.pakshadharmata !== true) defects.push('pakshadharmata is not established as true');
  if (!hasText(a.pakshaBasis)) defects.push('pakshaBasis is required to state why the reason is present in the subject');
  if (!hasText(a.vyapti)) defects.push('vyapti is required to state the pervasion claim');
  if (!hasText(a.vyaptiBasis)) defects.push('vyaptiBasis is required to state the basis for the pervasion');

  let examples = [];
  if (!Array.isArray(a.examples)) {
    defects.push('examples must be an array');
  } else if (a.examples.length === 0) {
    defects.push('at least one example is required');
  } else if (a.examples.length > MAX_EXAMPLES) {
    defects.push(`examples allows at most ${MAX_EXAMPLES} entries`);
    examples = a.examples.slice(0, MAX_EXAMPLES);
  } else {
    examples = a.examples;
  }

  const parsed = [];
  for (let i = 0; i < examples.length; i += 1) {
    const example = checkExample(examples[i], i, defects);
    if (example) parsed.push(example);
  }

  const counterexamples = parsed.filter((item) => item.hasHetu && !item.hasSadhya);
  const positives = parsed.filter((item) => item.hasHetu && item.hasSadhya);
  const negatives = parsed.filter((item) => !item.hasHetu && !item.hasSadhya);
  const other = parsed.filter((item) => !item.hasHetu && item.hasSadhya);
  const witness = positives.length > 0
    ? { kind: 'positive', case: positives[0].case }
    : negatives.length > 0
      ? { kind: 'negative', case: negatives[0].case }
      : { kind: 'none' };

  const wellFormed = defects.length === 0 && counterexamples.length === 0;
  return {
    schema: 'dsh.inference-check/v1',
    wellFormed,
    defects,
    subject: hasText(a.subject) ? a.subject.trim() : null,
    sadhya: hasText(a.sadhya) ? a.sadhya.trim() : null,
    hetu: hasText(a.hetu) ? a.hetu.trim() : null,
    pakshadharmata: a.pakshadharmata === true,
    exampleCounts: {
      total: parsed.length,
      positive: positives.length,
      negative: negatives.length,
      counterexample: counterexamples.length,
      other: other.length,
    },
    counterexampleCount: counterexamples.length,
    counterexamples: counterexamples.map((item) => item.case),
    witness,
    note: '只查比量形式：理由是否被声明存在于宗、是否给出遍充与依据、例子是否含反例；wellFormed 不表示命题为真、来源可靠、推理者可信或传统立场成立。',
  };
}
