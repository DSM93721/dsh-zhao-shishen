// The one public Shishen entry mounts the whole runtime in one preset scope.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, inject, name, readPlaybook } from '../lib/root.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function harness() {
  const tools = [];
  const providers = new Map();
  const listeners = new Map();
  const skills = new Map();
  const warnings = [];
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {
          const index = tools.indexOf(definition);
          if (index >= 0) tools.splice(index, 1);
        };
      },
    },
    systemPrompt: {
      context(provider) {
        providers.set(provider.name, provider);
        return () => providers.delete(provider.name);
      },
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(listener);
      return () => listeners.get(event)?.delete(listener);
    },
    get(service) {
      if (service === 'skills') {
        return {
          register(skill) {
            skills.set(skill.name, skill);
            return () => skills.delete(skill.name);
          },
        };
      }
      return undefined;
    },
  };
  return { ctx, tools, providers, listeners, skills, warnings };
}

test('root metadata and playbook are self-owned', () => {
  assert.equal(name, 'zhao-shishen');
  assert.deepEqual([...inject].sort(), ['agents', 'systemPrompt', 'tools']);
  const playbook = readPlaybook();
  assert.equal(playbook.name, 'zhao-playbook');
  assert.match(playbook.description, /^照识神操作手册：/);
  assert.equal(playbook.source, 'runtime');
  assert.match(playbook.content, /^# 照识神操作手册/);
  assert.doesNotMatch(playbook.content, /^---/);
  assert.ok(fs.existsSync(playbook.path));
  const source = fs.readFileSync(path.join(here, '..', 'lib', 'root.js'), 'utf8');
  assert.doesNotMatch(source, /zhao-yuanshen|yuanshen\.json|dsh-zhao-agent/);
});

test('zero-config root assembles all organs, their cards and the skill in one scope', () => {
  const h = harness();
  const dispose = apply(h.ctx, { environment: { network: false } });
  assert.deepEqual(h.warnings, []);

  assert.deepEqual(h.tools.map((tool) => tool.name).sort(), [
    'zhao_check', 'zhao_claims', 'zhao_handoff', 'zhao_mirror', 'zhao_scar', 'zhao_watch',
  ]);
  assert.deepEqual([...h.providers.keys()].sort(), [
    'zhao:anchor', 'zhao:env', 'zhao:handoff', 'zhao:metabolism', 'zhao:sub-sense', 'zhao:work',
  ]);
  for (const event of [
    'tools/result', 'tools/pre-execute', 'session/event', 'session/disposed',
    'subagent/start', 'subagent/end', 'agent/turn-stopping',
  ]) {
    assert.ok((h.listeners.get(event)?.size || 0) > 0, `root should subscribe ${event}`);
  }

  const skill = h.skills.get('zhao-playbook');
  assert.ok(skill, 'root registers its own runtime skill');
  assert.match(skill.description, /^照识神操作手册：/);
  assert.match(skill.content, /^# 照识神操作手册/);
  assert.equal(skill.source, 'runtime');
  assert.ok(skill.path.endsWith(path.join('skills', 'zhao-playbook', 'SKILL.md')));

  dispose();
  assert.deepEqual(h.tools, []);
  assert.deepEqual([...h.providers.keys()], []);
  assert.ok([...h.listeners.values()].every((set) => set.size === 0));
  assert.equal(h.skills.size, 0);
  dispose();
});

test('a host without a skill registry still gets the runtime organs', () => {
  const h = harness();
  h.ctx.get = () => undefined;
  const dispose = apply(h.ctx, { environment: { network: false }, skill: false });
  assert.equal(h.tools.length, 6);
  assert.equal(h.providers.size, 6);
  assert.deepEqual(h.warnings, []);
  dispose();
});
