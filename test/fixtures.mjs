import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

export function makeHarness() {
  const registered = [];
  const sections = [];
  const listeners = new Map();
  const agents = new Map();
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {
          const index = registered.indexOf(definition);
          if (index >= 0) registered.splice(index, 1);
        };
      },
    },
    on(event, listener) {
      const bucket = listeners.get(event) || [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return () => {
        const current = listeners.get(event) || [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition);
        return () => {
          const index = sections.indexOf(definition);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    get(name) {
      if (name === 'agents') return { get: (id) => agents.get(id) };
      return undefined;
    },
  };
  const dispose = apply(ctx, {});
  const tool = (name) => {
    const found = registered.find((item) => item.name === name);
    assert.ok(found, `tool not registered: ${name}`);
    return found;
  };
  function emit(event, ...args) {
    for (const listener of [...(listeners.get(event) || [])]) listener(...args);
  }
  return {
    registered,
    sections,
    dispose,
    tool,
    ctx,
    agents,
    emit,
    call: (name, args, exec) => tool(name).execute(args, exec),
  };
}
