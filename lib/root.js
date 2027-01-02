// 照 · 识神 / single public plugin entry.
//
// The host mounts this one plugin into a preset scope. Everything else here
// (tools, automatic cards, observers, immune brake, subagent sense and the
// playbook) is assembled internally. No host preset supplies organ config,
// mode id or skill paths: zero config is the complete, tuned Shishen.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as toolZhao from './index.js';
import * as envContext from './env-context.js';
import * as workState from './work-state.js';
import * as metabolism from './metabolism-host.js';
import * as immune from './immune.js';
import * as subSense from './sub-sense.js';

export const name = 'zhao-shishen';
// Union of the organs' host services. `skills` is optional and looked up with
// ctx.get so the package still runs on a host without a skill registry.
export const inject = ['tools', 'systemPrompt', 'agents'];

const here = path.dirname(fileURLToPath(import.meta.url));
const playbookPath = path.resolve(here, '..', 'skills', 'zhao-playbook', 'SKILL.md');

// Shishen owns these defaults. In particular the perception organs include
// subagents on their own (their own WORK/ENV-SUB/META views), while the root
// session's finish check remains root-only. Since 0.19.0 the immune organ also
// observes subagents in read-only 'perception' mode: each subagent gets its
// own loop= stall cue, never scars or blocking. includeSubagents:true opts a
// subagent into the full blocking reflex; false turns observation off.
// An empty `presets` filter follows whichever mode mounts this plugin; no mode
// id is embedded here.
const ORGAN_DEFAULTS = Object.freeze({
  tools: Object.freeze({}),
  environment: Object.freeze({}),
  work: Object.freeze({ includeSubagents: 'perception' }),
  metabolism: Object.freeze({ includeSubagents: 'perception' }),
  immune: Object.freeze({ includeSubagents: 'perception' }),
  subSense: Object.freeze({}),
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function settingsFor(organ, config) {
  const override = isRecord(config) && isRecord(config[organ]) ? config[organ] : {};
  return { ...ORGAN_DEFAULTS[organ], ...override };
}

function warn(ctx, message, error) {
  try {
    const detail = error && typeof error.message === 'string' ? `: ${error.message}` : '';
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(`${message}${detail}`);
  } catch {
    // Logging must never take down the other organs.
  }
}

export function readPlaybook() {
  const raw = fs.readFileSync(playbookPath, 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) throw new Error('zhao-shishen: playbook is missing YAML frontmatter');
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (pair) meta[pair[1]] = pair[2].trim();
  }
  if (!meta.name || !meta.description) {
    throw new Error('zhao-shishen: playbook frontmatter requires name and description');
  }
  return {
    name: meta.name,
    description: meta.description,
    content: match[2].trim(),
    source: 'runtime',
    path: playbookPath,
  };
}

export function apply(ctx, config = {}) {
  const disposers = [];

  // The playbook is Shishen's own runtime skill. Registering during apply files
  // it into this preset's skill layer, never the global layer.
  if (!(isRecord(config) && config.skill === false)) {
    try {
      const skills = typeof ctx?.get === 'function' ? ctx.get('skills') : undefined;
      if (skills && typeof skills.register === 'function') {
        const dispose = skills.register(readPlaybook());
        if (typeof dispose === 'function') disposers.push(dispose);
      }
    } catch (error) {
      warn(ctx, 'zhao-shishen: playbook registration failed', error);
    }
  }

  for (const [organ, plugin] of [
    ['tools', toolZhao],
    ['environment', envContext],
    ['work', workState],
    ['metabolism', metabolism],
    ['immune', immune],
    ['subSense', subSense],
  ]) {
    try {
      if (typeof plugin.apply !== 'function') throw new TypeError(`${plugin.name || organ} has no apply()`);
      const dispose = plugin.apply(ctx, settingsFor(organ, config));
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      // Keep the same fault isolation the six separate rows had: one organ
      // failing must not take away the others.
      warn(ctx, `zhao-shishen: ${plugin.name || organ} failed to start`, error);
    }
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // Continue disposing the remaining organs.
      }
    }
  };
}
