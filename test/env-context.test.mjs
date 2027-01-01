import assert from 'node:assert/strict';
import test from 'node:test';
import {
  apply,
  buildEnvSnapshot,
  classifyWebOutcome,
  createFeedbackState,
  detectHardware,
  formatHardware,
  inject,
  name,
  normalizeConfig,
  reduceSessionEvent,
  SENSOR_IDS,
} from '../lib/env-context.js';

function makeHarness(options = {}) {
  const contexts = [];
  const handlers = [];
  const pressure = options.pressure === undefined
    ? { projectedTokens: 46000, pressureTokens: 44000, contextWindow: 200000 }
    : options.pressure;
  const usage = options.usage === undefined
    ? { uncachedInputTokens: 12000, cacheReadTokens: 2000, cacheWriteTokens: 1000, outputTokens: 3000 }
    : options.usage;
  const agent = { id: 'session-1' };
  const ctx = {
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
        return () => {
          const index = contexts.indexOf(definition);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    },
    agents: {
      turnBoundaryOf() { return { lastTurn: options.turn === undefined ? 7 : options.turn }; },
      get(id) { return id === 'session-1' ? agent : undefined; },
    },
    on(event, handler) {
      if (event === 'session/event') {
        handlers.push(handler);
        return () => {
          const index = handlers.indexOf(handler);
          if (index >= 0) handlers.splice(index, 1);
        };
      }
      return () => {};
    },
    get(service) {
      if (options.missingServices) return undefined;
      if (service === 'tokenMeter') return { contextPressure: () => pressure };
      if (service === 'sessionProjections') return { getProjections: () => ({ values: { tokenUsage: usage } }) };
      if (options.services && service in options.services) return options.services[service];
      return undefined;
    },
  };
  const session = {
    id: 'session-1',
    seq: options.seq === undefined ? 0 : options.seq,
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...(options.header || {}) },
    requestContext() {
      return options.route === undefined
        ? { provider: 'zhao', model: 'auto', contextWindow: 200000 }
        : options.route;
    },
    ...(options.snapshotEvents ? { snapshotEvents: () => options.snapshotEvents } : {}),
  };
  // Keep unit tests hermetic; network injection is tested with explicit samples.
  const dispose = apply(ctx, { network: false, ...(options.config || {}) });
  const emit = (event) => {
    for (const handler of handlers) handler(session, event);
  };
  return { ctx, contexts, handlers, dispose, session, emit };
}

function stateServices() {
  return {
    goals: {
      get: () => ({
        phase: 'active',
        objective: '完成联动优化',
        roundsStarted: 3,
        maxGoalRounds: 12,
      }),
    },
    planMode: { get: () => ({ active: true, pending: true }) },
    jobs: {
      list: () => [
        { status: 'running', label: 'build' },
        { status: 'completed', label: 'old' },
        { status: 'stopping', label: 'stop' },
      ],
    },
    agentTeams: {
      isEnabled: () => true,
      listTasks: () => [
        { status: 'pending', subject: 'a' },
        { status: 'in_progress', subject: 'b' },
        { status: 'completed', subject: 'c' },
      ],
    },
    subagents: { capacityOf: () => ({ running: 1, limit: 4 }) },
  };
}

test('env context registers a required preset organ that survives optional runtime suppression', () => {
  const harness = makeHarness();
  assert.equal(name, 'zhao-env-context');
  assert.deepEqual([...inject].sort(), ['agents', 'systemPrompt']);
  assert.equal(harness.contexts.length, 1);
  const definition = harness.contexts[0];
  assert.equal(definition.name, 'zhao:env');
  assert.equal(definition.order, 230);
  assert.equal(definition.required, true);
  assert.equal(definition.interpolate, false);
  const text = definition.text({ session: harness.session });
  assert.match(text, /^\[ENV\] preset=zhao-yuanshen route=zhao\/auto gateway=zhao/m);
  assert.match(text, /turn=7/);
  assert.match(text, /ctx=20-30% window=200k usage=in10k\/out0/);
  assert.match(text, /hw=cpu\d+t\/ram\d+(\.\d)?G/);
  assert.match(text, /host-injected/);
  assert.match(text, /not billing/);
  assert.doesNotMatch(text, /15000/);
  assert.doesNotMatch(text, /goal=|plan=|jobs=|team=|sub=|ws=|fb=/);
  harness.dispose();
  assert.equal(harness.contexts.length, 0);
  assert.equal(harness.handlers.length, 0);
});

test('env context no longer registers an automatic method-habits prompt', () => {
  const harness = makeHarness();
  assert.deepEqual(harness.contexts.map((context) => context.name), ['zhao:env']);
  assert.equal('methodHabits' in normalizeConfig({}), false);
  assert.equal('methodHabits' in normalizeConfig({ methodHabits: true }), false);
  harness.dispose();
});

test('env context follows its mounting mode by default and filters only when configured', () => {
  const follows = makeHarness({ header: { agentPreset: 'standard' } });
  assert.match(follows.contexts[0].text({ session: follows.session }), /preset=standard/);
  const standard = makeHarness({ header: { agentPreset: 'standard' }, config: { presets: ['zhao-yuanshen'] } });
  assert.equal(standard.contexts[0].text({ session: standard.session }), '');
  const wildcard = makeHarness({ header: { agentPreset: 'standard' }, config: { presets: ['*'] } });
  assert.match(wildcard.contexts[0].text({ session: wildcard.session }), /preset=standard/);
  const subagent = makeHarness({ header: { origin: 'subagent' } });
  assert.equal(subagent.contexts[0].text({ session: subagent.session }), '');
  const included = makeHarness({ header: { origin: 'subagent' }, config: { includeSubagents: true } });
  assert.match(included.contexts[0].text({ session: included.session }), /\[ENV\]/);
  const perception = makeHarness({
    header: { origin: 'subagent' },
    config: { includeSubagents: 'perception' },
    services: stateServices(),
  });
  const perceptionText = perception.contexts[0].text({ session: perception.session });
  assert.match(perceptionText, /^\[ENV-SUB\] role=subagent/m);
  assert.doesNotMatch(perceptionText, /preset=|route=|goal=|plan=|jobs=|team=|sub=/);
  assert.doesNotMatch(perceptionText, /^\[ENV\]/m);
  for (const item of [follows, standard, wildcard, subagent, included, perception]) item.dispose();
});

test('env context degrades cleanly when optional services are absent', () => {
  const harness = makeHarness({ missingServices: true });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /^\[ENV\] preset=zhao-yuanshen/m);
  assert.match(text, /turn=7/);
  assert.doesNotMatch(text, /ctx=|usage=/);
  assert.doesNotMatch(text, /goal=|plan=|jobs=|team=|sub=|ws=|fb=/);
  assert.match(text, /omitted=unknown/);
  harness.dispose();
});

test('env context honors maxChars and can be disabled', () => {
  const compact = makeHarness({ config: { maxChars: 200 } });
  const compactText = compact.contexts[0].text({ session: compact.session });
  assert.ok(compactText.length <= 200);
  compact.dispose();
  const long = makeHarness({
    route: { provider: 'zhao', model: 'x'.repeat(300) },
    config: { maxChars: 200 },
  });
  const longText = long.contexts[0].text({ session: long.session });
  assert.equal(longText.length, 200);
  assert.ok(longText.endsWith('…'));
  long.dispose();
  const disabled = makeHarness({ config: { enabled: false } });
  assert.equal(disabled.contexts.length, 0);
  disabled.dispose();
});

test('env context config validation is explicit', () => {
  assert.deepEqual(normalizeConfig({}), {
    enabled: true,
    presets: [],
    includeSubagents: false,
    pressureBand: 10,
    usageBand: 10000,
    maxChars: 480,
    optionalBudget: 220,
    hardware: true,
    network: true,
    networkHost: 'api.deepseek.com',
    networkPort: 443,
    networkSamples: 3,
    networkTimeoutMs: 800,
    networkGapMs: 120,
    networkRefreshMs: 60000,
    sensors: [...SENSOR_IDS],
    workspaceFiles: 2,
    workspaceListThreshold: 5,
  });
  assert.throws(() => normalizeConfig({ pressureBand: 0 }), /pressureBand/);
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, []);
  assert.throws(() => normalizeConfig({ presets: [''] }), /presets/);
  assert.throws(() => normalizeConfig({ maxChars: 50 }), /maxChars/);
  assert.throws(() => normalizeConfig({ sensors: ['bogus'] }), /sensors/);
  assert.throws(() => normalizeConfig({ workspaceFiles: 6 }), /workspaceFiles/);
  assert.throws(() => normalizeConfig({ optionalBudget: -1 }), /optionalBudget/);
  assert.throws(() => normalizeConfig({ workspaceListThreshold: 51 }), /workspaceListThreshold/);
  assert.throws(() => normalizeConfig({ hardware: 'yes' }), /hardware/);
  assert.throws(() => normalizeConfig({ network: 'yes' }), /network/);
  assert.throws(() => normalizeConfig({ networkHost: 'https://x' }), /networkHost/);
  assert.throws(() => normalizeConfig({ networkPort: 0 }), /networkPort/);
  assert.throws(() => normalizeConfig({ networkSamples: 9 }), /networkSamples/);
  assert.throws(() => normalizeConfig({ networkTimeoutMs: 50 }), /networkTimeoutMs/);
  assert.throws(() => normalizeConfig({ networkGapMs: 1001 }), /networkGapMs/);
  assert.throws(() => normalizeConfig({ networkRefreshMs: 1000 }), /networkRefreshMs/);
});

test('hardware hint is coarse, cached and privacy-bounded', () => {
  assert.equal(formatHardware({ threads: 8, ramGiB: 7.8 }), 'cpu8t/ram7.8G');
  assert.equal(formatHardware({ threads: 16, ramGiB: 16 }), 'cpu16t/ram16G');
  assert.equal(formatHardware({ threads: 4 }), 'cpu4t');
  assert.equal(formatHardware({ ramGiB: 0.1 }), 'ram0.1G');
  assert.equal(formatHardware({}), '');
  assert.equal(formatHardware(null), '');
  const detected = detectHardware();
  assert.ok(Number.isInteger(detected.threads) && detected.threads >= 1);
  assert.ok(Number.isFinite(detected.ramGiB) && detected.ramGiB > 0);
  const harness = makeHarness();
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, new RegExp(`hw=cpu${detected.threads}t/ram${detected.ramGiB}G`));
  assert.doesNotMatch(text, /Intel|AMD|GHz|hostname/i);
  harness.dispose();
  const off = makeHarness({ config: { hardware: false } });
  assert.doesNotMatch(off.contexts[0].text({ session: off.session }), /hw=cpu/);
  off.dispose();
});

test('env snapshot uses pressure fallback and shows no invented numbers', () => {
  const ctx = {
    get(service) {
      if (service === 'tokenMeter') return { contextPressure: () => ({ pressureTokens: 50000, contextWindow: 100000 }) };
      return undefined;
    },
    agents: { turnBoundaryOf: () => ({ lastTurn: 3 }) },
  };
  const session = {
    header: { agentPreset: 'zhao-yuanshen' },
    requestContext: () => ({ provider: 'other', model: 'm1' }),
  };
  const text = buildEnvSnapshot(ctx, session, {});
  assert.match(text, /ctx=50-60% window=100k/);
  assert.match(text, /route=other\/m1/);
  assert.doesNotMatch(text, /gateway=zhao/);
  assert.doesNotMatch(text, /usage=/);
  assert.doesNotMatch(text, /goal=|plan=|jobs=|team=|sub=|ws=|fb=/);
});

test('env snapshot scales large cumulative usage without hiding output', () => {
  const harness = makeHarness({
    usage: {
      uncachedInputTokens: 58100000,
      cacheReadTokens: 20000,
      cacheWriteTokens: 10000,
      outputTokens: 390000,
    },
  });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /usage=in58M\/out390k/);
  harness.dispose();
});

test('network fluctuation is a single compact line in the env snapshot', () => {
  const ctx = {
    get(service) {
      if (service === 'tokenMeter') return { contextPressure: () => ({ pressureTokens: 32000, contextWindow: 200000 }) };
      return undefined;
    },
    agents: { turnBoundaryOf: () => ({ lastTurn: 7 }) },
  };
  const session = {
    header: { agentPreset: 'zhao-yuanshen' },
    requestContext: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }),
  };
  const okSample = {
    host: 'api.deepseek.com', port: 443, samples: 3, okCount: 3,
    failCount: 0, lossPct: 0, avgRttMs: 42, jitterMs: 6, status: 'ok',
  };
  const text = buildEnvSnapshot(ctx, session, { network: true }, createFeedbackState(), okSample);
  const netLine = text.split('\n').find((line) => line.startsWith('net='));
  assert.equal(netLine, 'net=ok rtt=42ms jitter=6ms');
  assert.ok(netLine.length <= 32);
  assert.ok(text.length < 330);

  const jittery = buildEnvSnapshot(ctx, session, { network: true }, createFeedbackState(), {
    ...okSample, status: 'jittery', avgRttMs: 65, jitterMs: 41, lossPct: 33, okCount: 2, failCount: 1,
  });
  assert.match(jittery, /^net=jittery rtt=65ms jitter=41ms loss=33%$/m);

  const down = buildEnvSnapshot(ctx, session, { network: true }, createFeedbackState(), { status: 'down' });
  assert.match(down, /^net=down$/m);

  const off = buildEnvSnapshot(ctx, session, { network: false }, createFeedbackState(), okSample);
  assert.doesNotMatch(off, /^net=/m);

  const missing = buildEnvSnapshot(ctx, session, { network: true }, createFeedbackState(), null);
  assert.doesNotMatch(missing, /^net=/m);
});

test('state sensors add compact goal, plan, job, team and subagent awareness', () => {
  const harness = makeHarness({ services: stateServices() });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /goal=active 3\/12 "完成联动优化"/);
  assert.match(text, /plan=active\+pending/);
  assert.match(text, /jobs=1run\+1stop/);
  assert.match(text, /team=pending1\/progress1\/done1/);
  assert.match(text, /sub=1\/4/);
  harness.dispose();
  // Empty/absent state omits the optional line instead of inventing values.
  const none = makeHarness({ services: {} });
  assert.doesNotMatch(none.contexts[0].text({ session: none.session }), /goal=|plan=|jobs=|team=|sub=/);
  none.dispose();
  // Selecting feedback-only keeps the optional state sensors off.
  const filtered = makeHarness({ services: stateServices(), config: { sensors: ['feedback'] } });
  assert.doesNotMatch(filtered.contexts[0].text({ session: filtered.session }), /goal=|plan=|jobs=|team=|sub=/);
  filtered.dispose();
});

test('optional signals respect budgets and keep high-utility lines first', () => {
  const harness = makeHarness({ services: stateServices(), config: { maxChars: 230 } });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.ok(text.length <= 230);
  assert.match(text, /note=host-injected/);
  assert.match(text, /plan=active\+pending/);
  assert.doesNotMatch(text, /goal=/);
  harness.dispose();
  const budgeted = makeHarness({ services: stateServices(), config: { optionalBudget: 20 } });
  const budgetedText = budgeted.contexts[0].text({ session: budgeted.session });
  assert.match(budgetedText, /plan=active\+pending/);
  assert.doesNotMatch(budgetedText, /jobs=|goal=|team=|sub=/);
  assert.match(budgetedText, /note=host-injected/);
  budgeted.dispose();
});

test('ENV discloses known signals omitted by budget without displacing selected ones', () => {
  // When everything non-empty fits, the note keeps its original wording and
  // does not invent an eviction.
  const full = makeHarness({ services: stateServices() });
  const fullText = full.contexts[0].text({ session: full.session });
  for (const key of ['plan=', 'jobs=', 'goal=', 'team=', 'sub=']) assert.match(fullText, new RegExp(`^${key}`, 'm'));
  assert.doesNotMatch(fullText, /evicted=/);
  full.dispose();

  // optionalBudget is charged only for emitted signal lines. A bounded list of
  // skipped sensor keys is appended without eating that budget.
  const budgeted = makeHarness({ services: stateServices(), config: { optionalBudget: 20 } });
  const budgetedText = budgeted.contexts[0].text({ session: budgeted.session });
  assert.ok(budgetedText.length <= 480);
  assert.match(budgetedText, /^plan=active\+pending$/m);
  assert.doesNotMatch(budgetedText, /^(?:jobs|goal|team|sub)=/m);
  assert.match(budgetedText, /omitted=unknown evicted=jobs,goal,team,sub$/);
  budgeted.dispose();

  const zero = makeHarness({ services: stateServices(), config: { optionalBudget: 0 } });
  const zeroText = zero.contexts[0].text({ session: zero.session });
  assert.doesNotMatch(zeroText, /^(?:plan|jobs|goal|team|sub)=/m);
  assert.match(zeroText, /omitted=unknown evicted=plan,jobs,goal,team,sub$/);
  assert.ok(zeroText.length <= 480);
  zero.dispose();

  // Tight maxChars: keep the high-value selected signals, then trade the
  // generic unknown marker for the most names/count that fit. Never truncate
  // mid-name or evict plan/sub to make room for metadata.
  const tight = makeHarness({ services: stateServices(), config: { maxChars: 230 } });
  const tightText = tight.contexts[0].text({ session: tight.session });
  assert.ok(tightText.length <= 230);
  assert.match(tightText, /^plan=active\+pending$/m);
  assert.match(tightText, /^sub=1\/4$/m);
  assert.match(tightText, /not billing; evicted=jobs,goal\+1$/);
  assert.doesNotMatch(tightText, /omitted=unknown/);
  tight.dispose();

  // The most constrained combination shows all four evicted names after plan.
  const both = makeHarness({ services: stateServices(), config: { maxChars: 230, optionalBudget: 20 } });
  const bothText = both.contexts[0].text({ session: both.session });
  assert.ok(bothText.length <= 230);
  assert.match(bothText, /^plan=active\+pending$/m);
  assert.match(bothText, /not billing; evicted=jobs,goal,team,sub$/);
  both.dispose();

  // Disabled or empty sensors are not reported as evicted.
  const subset = makeHarness({ services: stateServices(), config: { sensors: ['plan'], optionalBudget: 0 } });
  const subsetText = subset.contexts[0].text({ session: subset.session });
  assert.match(subsetText, /omitted=unknown evicted=plan$/);
  assert.doesNotMatch(subsetText, /jobs|goal|team|sub=|feedback/);
  subset.dispose();
  const quiet = makeHarness({ services: stateServices(), config: { sensors: ['feedback'], optionalBudget: 0 } });
  const quietText = quiet.contexts[0].text({ session: quiet.session });
  assert.match(quietText, /omitted=unknown$/);
  assert.doesNotMatch(quietText, /evicted=/);
  quiet.dispose();
});

test('session events produce compact feedback and workspace digests', () => {
  const services = {
    workspaceChanges: {
      summary: () => ({
        turn: 8,
        total: 2,
        added: 10,
        deleted: 3,
        files: [{ display: 'src/a.js' }, { display: 'src/b.js' }],
      }),
    },
  };
  const harness = makeHarness({ services });
  harness.emit({ type: 'turn/start', data: { turn: 8 } });
  harness.emit({ type: 'tool/call', data: { callId: 'c1', name: 'zhao_check' } });
  harness.emit({
    type: 'tool/result',
    data: { message: { toolCallId: 'c1', isError: true }, error: { code: 'X' } },
  });
  harness.emit({ type: 'workspace/changes', seq: 42, data: { turn: 8 } });
  harness.emit({ type: 'turn/end', data: { turn: 8, reason: { kind: 'error' } } });
  let text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /ws=turn 8 files=2 \+10\/-3 paths=src\/a\.js,src\/b\.js/);
  assert.match(text, /fb=prev:toolErr=1\(last=zhao_check\); prev:end=error/);
  // A fresh turn resets the current counters; new failures are reported as 本轮.
  harness.emit({ type: 'turn/start', data: { turn: 9 } });
  harness.emit({ type: 'tool/call', data: { callId: 'c2', name: 'zhao_check' } });
  harness.emit({
    type: 'tool/result',
    data: { message: { toolCallId: 'c2', isError: true } },
  });
  text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /cur:toolErr=1\(last=zhao_check\)/);
  assert.match(text, /prev:toolErr=1\(last=zhao_check\)/);
  harness.dispose();
});

test('large workspace changes stay count-only to protect the token budget', () => {
  const services = {
    workspaceChanges: {
      summary: () => ({
        turn: 8,
        total: 20,
        added: 612,
        deleted: 61,
        files: [{ display: 'dsh-zhao-engineering/CHANGELOG.md' }, { display: 'README.md' }],
      }),
    },
  };
  const harness = makeHarness({ services });
  harness.emit({ type: 'workspace/changes', seq: 1, data: { turn: 8 } });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /ws=turn 8 files=20 \+612\/-61/);
  assert.doesNotMatch(text, /CHANGELOG\.md/);
  harness.dispose();
});

test('workspace seeding uses recent session events without a full scan', () => {
  const services = {
    workspaceChanges: {
      summary: () => ({
        turn: 7,
        total: 1,
        added: 4,
        deleted: 1,
        files: [{ display: 'docs/a.md' }],
      }),
    },
  };
  const harness = makeHarness({
    services,
    seq: 10,
    snapshotEvents: [
      { type: 'workspace/changes', seq: 9 },
      { type: 'tool/call', seq: 10 },
    ],
  });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /ws=turn 7 files=1 \+4\/-1 paths=docs\/a\.md/);
  harness.dispose();
});

test('feedback reducer is robust to missing fields and turn resets', () => {
  const state = createFeedbackState();
  reduceSessionEvent(state, { type: 'tool/call', data: {} });
  reduceSessionEvent(state, { type: 'tool/result', data: { message: { isError: true } } });
  assert.equal(state.current.toolCalls, 1);
  assert.equal(state.current.toolErrors, 1);
  reduceSessionEvent(state, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  assert.equal(state.current.toolErrors, 0);
  assert.equal(state.lastTurn.toolErrors, 1);
  assert.equal(state.lastTurn.reason, 'aborted');
  reduceSessionEvent(state, { type: 'turn/start', data: { turn: 2 } });
  assert.equal(state.current.toolErrors, 0);
  assert.equal(reduceSessionEvent(state, null), state);
  assert.equal(state.current.toolErrors, 0);
});

test('web_fetch outcomes leave a bounded, host-only recency memo in ENV', () => {
  const harness = makeHarness({ config: { network: false } });
  harness.emit({ type: 'turn/start', data: { turn: 3 } });
  harness.emit({
    type: 'tool/call',
    data: {
      callId: 'w1',
      name: 'web_fetch',
      arguments: JSON.stringify({ url: 'https://www.google.com/search?q=private-query' }),
    },
  });
  harness.emit({
    type: 'tool/result',
    data: {
      message: {
        toolCallId: 'w1',
        isError: true,
        content: [{ type: 'text', text: 'Error: request timed out after 20s' }],
      },
    },
  });
  harness.emit({
    type: 'tool/call',
    data: { callId: 'w2', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://arxiv.org/abs/1234.5678' }) },
  });
  harness.emit({
    type: 'tool/result',
    data: { message: { toolCallId: 'w2', isError: false, content: [{ type: 'text', text: 'paper body' }] } },
  });
  harness.emit({
    type: 'tool/call',
    data: { callId: 'w3', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://www.science.org/doi/10.1126/science.abc' }) },
  });
  harness.emit({
    type: 'tool/result',
    data: { message: { toolCallId: 'w3', isError: true, content: 'HTTP 403 Forbidden' } },
  });
  const text = harness.contexts[0].text({ session: harness.session });
  assert.match(text, /^web=science\.org:403,arxiv\.org:ok,google\.com:timeout$/m);
  assert.doesNotMatch(text, /private-query|1234\.5678|science\.abc|paper body/);
  assert.equal(classifyWebOutcome({ message: { isError: true, content: '429 Too Many Requests' } }), '429');
  assert.equal(classifyWebOutcome({ message: { isError: false } }), 'ok');
  harness.dispose();
});

test('web host memo keeps only the most recent bounded hosts after repeated outcomes', () => {
  const state = createFeedbackState();
  for (let index = 0; index < 12; index += 1) {
    const callId = `b${index}`;
    reduceSessionEvent(state, {
      type: 'tool/call',
      data: { callId, name: 'web_fetch', arguments: JSON.stringify({ url: `https://host${index}.example/a?secret=1` }) },
    });
    reduceSessionEvent(state, {
      type: 'tool/result',
      data: { message: { toolCallId: callId, isError: index % 2 === 0 } },
    });
  }
  assert.equal(state.webHosts.size, 8);
  assert.ok(!state.webHosts.has('host0.example'));
  assert.equal(state.webHosts.get('host10.example').cls, 'err');
  assert.equal(state.webHosts.get('host11.example').cls, 'ok');
  assert.equal(state.webHosts.get('host10.example').count, 1);
  // Calling the same failing host twice keeps a concise consecutive count.
  for (let index = 0; index < 2; index += 1) {
    const callId = `g${index}`;
    reduceSessionEvent(state, {
      type: 'tool/call',
      data: { callId, name: 'web_fetch', arguments: JSON.stringify({ url: 'https://www.google.com/' }) },
    });
    reduceSessionEvent(state, {
      type: 'tool/result',
      data: { message: { toolCallId: callId, isError: true, content: '403 Forbidden' } },
    });
  }
  assert.equal(state.webHosts.get('google.com').count, 2);
});
