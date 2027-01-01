import assert from 'node:assert/strict';
import test from 'node:test';
import {
  apply,
  buildMetabolismContext,
  collectHostObservation,
  createHostState,
  inject,
  name,
  normalizeConfig,
  reduceHostEvent,
} from '../lib/metabolism-host.js';

function stateServices() {
  return {
    goals: { get: () => ({ phase: 'active' }) },
    planMode: { get: () => ({ active: true, pending: false }) },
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

function makeHarness(options = {}) {
  const contexts = [];
  const handlers = [];
  let pressure = options.pressure === undefined
    ? { pressureTokens: 60000, contextWindow: 200000 }
    : options.pressure;
  let usage = options.usage === undefined
    ? { uncachedInputTokens: 10000, cacheReadTokens: 1000, cacheWriteTokens: 500, outputTokens: 2000 }
    : options.usage;
  let route = options.route === undefined
    ? { provider: 'test-provider', model: 'test-model', contextWindow: 200000 }
    : options.route;
  const agent = options.agent === undefined ? { id: 'session-1' } : options.agent;
  const services = options.services === undefined ? stateServices() : options.services;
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
      if (service === 'tokenMeter') {
        return options.missingTokenMeter ? undefined : { contextPressure: () => pressure };
      }
      if (service === 'sessionProjections') {
        return options.missingUsage ? undefined : { getProjections: () => ({ values: { tokenUsage: usage } }) };
      }
      return services[service];
    },
  };
  const session = {
    id: 'session-1',
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...(options.header || {}) },
    requestContext() { return route; },
  };
  const dispose = apply(ctx, options.config || {});
  const emit = (event) => {
    for (const handler of handlers) handler(session, event);
  };
  return {
    ctx,
    contexts,
    handlers,
    dispose,
    session,
    emit,
    setPressure(value) { pressure = value; },
    setUsage(value) { usage = value; },
    setRoute(value) { route = value; },
  };
}

test('metabolism host config is strict and contains no quota or floor settings', () => {
  assert.deepEqual(normalizeConfig({}), {
    enabled: true,
    presets: [],
    includeSubagents: false,
  });
  for (const key of ['budgetTokens', 'maxTokens', 'floor', 'quota']) {
    assert.throws(() => normalizeConfig({ [key]: 1000 }), /unknown config key/);
  }
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled must be boolean/);
  assert.deepEqual(normalizeConfig({ presets: [] }).presets, []);
  assert.throws(() => normalizeConfig({ presets: [''] }), /presets/);
  assert.throws(() => normalizeConfig({ includeSubagents: 1 }), /includeSubagents/);
});

test('metabolism host registers a required observe-only organ and reports a first sample', () => {
  const harness = makeHarness();
  assert.equal(name, 'zhao-metabolism');
  assert.deepEqual([...inject].sort(), ['agents', 'systemPrompt']);
  assert.equal(harness.contexts.length, 1);
  const definition = harness.contexts[0];
  assert.equal(definition.name, 'zhao:metabolism');
  assert.equal(definition.order, 240);
  assert.equal(definition.required, true);
  assert.equal(definition.interpolate, false);
  const text = definition.text({ session: harness.session });
  assert.match(
    text,
    /^\[META\] observe-only; no-quota; budget=next-step range; group=test-provider\/test-model\/zhao-yuanshen\/200000 n=0 W=200000 reserve=0\.700\[0\.700,0\.700\]/,
  );
  assert.match(text, /floor=[0-9.]+ budget=\[[0-9.]+,[0-9.]+\] burn=\[[0-9.]+,[0-9.]+\] h=1 zone=green hard=0\.\.1/);
  assert.match(text, /missing=errorRate/);
  assert.doesNotMatch(text, /13500/);
  harness.dispose();
  assert.equal(harness.contexts.length, 0);
  assert.equal(harness.handlers.length, 0);
});

test('metabolism host follows its mounting mode by default and filters only when configured', () => {
  const follows = makeHarness({ header: { agentPreset: 'standard' } });
  assert.match(follows.contexts[0].text({ session: follows.session }), /\[META\] observe-only/);
  const standard = makeHarness({ header: { agentPreset: 'standard' }, config: { presets: ['zhao-yuanshen'] } });
  assert.equal(standard.contexts[0].text({ session: standard.session }), '');
  const wildcard = makeHarness({ header: { agentPreset: 'standard' }, config: { presets: ['*'] } });
  assert.match(wildcard.contexts[0].text({ session: wildcard.session }), /\[META\] observe-only/);
  const subagent = makeHarness({ header: { origin: 'subagent' } });
  assert.equal(subagent.contexts[0].text({ session: subagent.session }), '');
  const included = makeHarness({ header: { origin: 'subagent' }, config: { includeSubagents: true } });
  assert.match(included.contexts[0].text({ session: included.session }), /\[META\] observe-only/);
  const disabled = makeHarness({ config: { enabled: false } });
  assert.equal(disabled.contexts.length, 0);
  for (const item of [follows, standard, wildcard, subagent, included, disabled]) item.dispose();
});

test('metabolism host updates only on new usage, caches duplicate assemblies, and keeps samples monotone', () => {
  const harness = makeHarness();
  const text = () => harness.contexts[0].text({ session: harness.session });
  const first = text();
  assert.match(first, / n=0 /);

  harness.setUsage({ uncachedInputTokens: 15000, outputTokens: 3000 });
  harness.emit({ type: 'assistant/message' });
  const second = text();
  assert.match(second, / n=1 /);
  assert.equal(text(), second);

  harness.emit({ type: 'turn/start' });
  const withoutNewUsage = text();
  assert.match(withoutNewUsage, / n=1 /);
  assert.equal(text(), withoutNewUsage);

  harness.setUsage({ uncachedInputTokens: 20000, outputTokens: 4000 });
  harness.emit({ type: 'assistant/message' });
  assert.match(text(), / n=2 /);
  harness.dispose();
});

test('metabolism host maps tool errors and tool calls into errorRate without inventing a missing signal', () => {
  const harness = makeHarness();
  const text = () => harness.contexts[0].text({ session: harness.session });
  assert.match(text(), /missing=errorRate/);

  harness.emit({ type: 'tool/call' });
  harness.emit({ type: 'tool/call' });
  harness.emit({ type: 'tool/result', data: { message: { isError: true } } });
  const withTools = text();
  assert.doesNotMatch(withTools, /missing=/);

  harness.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  harness.emit({ type: 'turn/start' });
  assert.doesNotMatch(text(), /missing=/);
  harness.dispose();
});

test('metabolism host degrades to empty output or explicit missing signals when sources are absent', () => {
  const noMeter = makeHarness({ missingTokenMeter: true });
  assert.equal(noMeter.contexts[0].text({ session: noMeter.session }), '');
  noMeter.dispose();

  const noUsage = makeHarness({ missingUsage: true });
  const noUsageText = noUsage.contexts[0].text({ session: noUsage.session });
  assert.match(noUsageText, /^\[META\] observe-only/);
  assert.match(noUsageText, / n=0 /);
  noUsage.dispose();

  const noAgent = makeHarness({ agent: null });
  const noAgentText = noAgent.contexts[0].text({ session: noAgent.session });
  assert.match(noAgentText, /missing=teamLoad,taskLoad,errorRate/);
  noAgent.dispose();

  const partial = makeHarness({
    services: {
      subagents: { capacityOf: () => ({ running: 1, limit: 4 }) },
    },
  });
  const partialText = partial.contexts[0].text({ session: partial.session });
  assert.match(partialText, /missing=taskLoad,errorRate/);
  partial.dispose();
});

test('metabolism host collects bounded team, task and error features from live-shaped services', () => {
  const harness = makeHarness();
  const state = createHostState();
  reduceHostEvent(state, { type: 'tool/call' });
  reduceHostEvent(state, { type: 'tool/call' });
  reduceHostEvent(state, { type: 'tool/result', data: { message: { isError: true } } });
  const collected = collectHostObservation(harness.ctx, harness.session, state);
  assert.equal(collected.groupKey, 'test-provider/test-model/zhao-yuanshen/200000');
  assert.equal(collected.usageTotal, 13500);
  assert.deepEqual(collected.observation, {
    contextWindow: 200000,
    usedTokens: 60000,
    horizon: 1,
    teamLoad: 0.25,
    taskLoad: 0.75,
    errorRate: 0.5,
  });
  const text = buildMetabolismContext(harness.ctx, harness.session, state);
  assert.match(text, / n=0 /);
  assert.doesNotMatch(text, /missing=/);
  harness.dispose();
});

test('metabolism host keeps groups independent and resets its usage baseline on route or window change', () => {
  const harness = makeHarness();
  const text = () => harness.contexts[0].text({ session: harness.session });
  assert.match(text(), /group=test-provider\/test-model\/zhao-yuanshen\/200000 n=0 /);
  harness.setUsage({ uncachedInputTokens: 15000, outputTokens: 3000 });
  harness.emit({ type: 'assistant/message' });
  assert.match(text(), / n=1 /);

  harness.setRoute({ provider: 'other-provider', model: 'other-model', contextWindow: 200000 });
  assert.match(text(), /group=other-provider\/other-model\/zhao-yuanshen\/200000 n=0 /);
  harness.setRoute({ provider: 'test-provider', model: 'test-model', contextWindow: 200000 });
  assert.match(text(), / n=1 /);

  harness.setPressure({ pressureTokens: 60000, contextWindow: 100000 });
  harness.setRoute({ provider: 'test-provider', model: 'test-model', contextWindow: 100000 });
  assert.match(text(), /group=test-provider\/test-model\/zhao-yuanshen\/100000 n=0 /);
  harness.dispose();
});
