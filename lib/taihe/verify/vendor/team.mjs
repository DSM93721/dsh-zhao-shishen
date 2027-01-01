// Deterministic team-size heuristic. It turns explicit task facts into a small,
// auditable recommendation; it is not a quality guarantee or an auto-spawner.
const MAX_EXTRA = 3;
const bool = (a, key, required) => {
  const v = a?.[key];
  if (v === undefined && !required) return false;
  if (typeof v !== 'boolean') throw new Error(`team:plan needs ${key}: boolean`);
  return v;
};
const count = (a, key) => {
  const v = a?.[key] ?? 0;
  if (!Number.isInteger(v) || v < 0 || v > MAX_EXTRA) throw new Error(`team:plan ${key} must be an integer 0..${MAX_EXTRA}`);
  return v;
};

export function plan(a = {}) {
  const lowAmbiguity = bool(a, 'lowAmbiguity', true);
  const selfVerifiable = bool(a, 'selfVerifiable', true);
  const independentChecks = count(a, 'independentChecks');
  const distinctWorkstreams = count(a, 'distinctWorkstreams');
  const sharedWrites = bool(a, 'sharedWrites', false);
  const highRisk = bool(a, 'highRisk', false);

  const add = [];
  if (!lowAmbiguity) add.push('ambiguity');
  if (!selfVerifiable) add.push('not-self-verifiable');
  if (highRisk) add.push('high-risk');
  if (independentChecks >= 1) add.push('independent-checks');
  if (distinctWorkstreams >= 2) add.push('multiple-workstreams');

  let agents = add.length ? 2 : 1;
  const third = [];
  if (independentChecks >= 2) { agents = 3; third.push('two-or-more-independent-checks'); }
  if (distinctWorkstreams >= 3) { agents = 3; third.push('three-or-more-workstreams'); }
  if (highRisk && (!lowAmbiguity || !selfVerifiable) && independentChecks >= 1) {
    agents = 3;
    third.push('high-risk-plus-ambiguity-or-unverifiable-plus-independent-check');
  }

  const verificationNeed = !lowAmbiguity || !selfVerifiable || highRisk || independentChecks >= 1;
  const roles = ['solver'];
  if (agents >= 2) roles.push(verificationNeed ? 'independent verifier' : 'second workstream owner');
  if (agents >= 3) {
    roles.push(independentChecks >= 2 ? 'second independent verifier'
      : distinctWorkstreams >= 3 ? 'third workstream owner' : 'independent critic');
  }

  // A board is for coordination that cannot be handled by the shared artifact
  // alone. It is not a default for a solo task or for a small one-file pair.
  const blackboard = agents === 1 ? 'unnecessary'
    : (sharedWrites || distinctWorkstreams >= 2 || agents === 3) ? 'recommended' : 'optional';

  const summary = agents === 1
    ? 'Solo: low ambiguity, self-verifiable, no named verification or workstream gap.'
    : `${agents} agents: ${[...add, ...third].join(', ')}.`;

  return {
    agents,
    spawn: agents - 1,
    roles,
    blackboard,
    summary,
    reasons: add.length ? add : ['no-named-gap'],
    thirdAgentFor: third,
    stopRule: 'Start with this team size. Add or keep another agent only after a new named verification or workstream gap appears. If an added member produces no new evidence or work product, stop adding agents.',
    caveats: [
      'Heuristic, not a quality guarantee: based on two small fieldwork cases (an open review and a one-file coding task), not a controlled law.',
      'Solo is the default for small, clear, self-verifiable tasks. Do not spawn agents merely to look parallel.',
    ],
  };
}
