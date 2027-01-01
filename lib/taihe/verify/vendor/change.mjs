// Generic GuanBian (观变) change lens helpers.
// Deterministic only: finite differences, trajectory contract checks and a reusable
// scaffold. It never turns a narrative into probabilities and never claims prediction.

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
const strArr = (v) => (Array.isArray(v) ? v.filter(isStr).map(String) : (isStr(v) ? [String(v)] : []));
const norm = (s) => String(s).replace(/[\s\p{P}\p{S}]/gu, '');

export const LENS_STEPS = [
  { id: 'frame', label: '边界与时点', question: '系统边界、所问、时间索引是什么？什么明确不在范围内？谁观察、粒度是什么？', output: 'system, time_index, observation_unit, scope' },
  { id: 'state', label: '势/基线', question: '此刻什么倾向/关系在生效？它依赖哪些条件（强度、约束、支撑、抑制、潜伏）？', output: 'state / tendency + conditions' },
  { id: 'first', label: '势之变（一阶）', question: '发生了什么变化？对象、方向、幅度/速率、迁移是什么？证据是什么？', output: 'first_order[] + evidence' },
  { id: 'second', label: '变之变（二阶）', question: '变化的方式本身怎样再变：加速、减速、转向、失效、再激活、换候选、再观测？', output: 'second_order[] + evidence' },
  { id: 'trigger', label: '触发/时窗', question: '什么条件或时点使趋势翻面？窗口何时打开/关闭？缺少什么信息？', output: 'trigger[] + horizon / unknowns' },
  { id: 'counter', label: '反事实/否证', question: '去掉哪一条件二阶判断会反转？什么证据/测试会推翻它？替代读法是什么？', output: 'counterfactuals, alternatives, falsifiers, next_checks' },
];

export function lens(a = {}) {
  return {
    schema: 'dsh.change-lens/v1',
    topic: isStr(a.topic) ? a.topic : null,
    core: 'Change the question from “what is it?” to “how is the tendency changing, and how is that way of changing itself changing?”',
    steps: LENS_STEPS.map((s) => ({ ...s })),
    required_report: {
      case: 'string (or system)', time_index: 'string',
      trajectory: 'array >= 2 nodes, each with t, state, first_order, second_order, trigger, evidence',
      counterfactuals: 'non-empty array', alternatives: 'non-empty array', falsifiers: 'non-empty array',
    },
    boundaries: [
      'Do not treat second_order as a paraphrase of first_order.',
      'Finite differences / qualitative tendencies, not predictions or probabilities.',
      'If a condition is not in the evidence, record unknown; do not invent it.',
    ],
  };
}

export function diff(a = {}) {
  if (!Array.isArray(a.values) || a.values.length < 3) throw new Error('change:diff needs values: number[] with length >= 3');
  const values = a.values.map(Number);
  if (values.some((x) => !Number.isFinite(x))) throw new Error('change:diff values must be finite numbers');
  const hasTimes = a.times !== undefined && a.times !== null;
  const times = hasTimes ? a.times.map(Number) : null;
  if (hasTimes) {
    if (times.length !== values.length || times.some((x) => !Number.isFinite(x))) throw new Error('change:diff times must be finite numbers matching values');
    for (let i = 1; i < times.length; i++) if (!(times[i] > times[i - 1])) throw new Error('change:diff times must be strictly increasing');
  }
  const tolerance = a.tolerance === undefined ? 0 : Number(a.tolerance);
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('change:diff tolerance must be a non-negative number');
  const delta = [], delta2 = [], rate = hasTimes ? [] : null, curvature = hasTimes ? [] : null;
  for (let i = 0; i < values.length - 1; i++) {
    const d = values[i + 1] - values[i];
    delta.push(d);
    if (hasTimes) rate.push(d / (times[i + 1] - times[i]));
  }
  for (let i = 0; i < delta.length - 1; i++) delta2.push(delta[i + 1] - delta[i]);
  if (hasTimes) for (let i = 0; i < rate.length - 1; i++) curvature.push(rate[i + 1] - rate[i]);
  const events = [];
  for (let i = 0; i < delta2.length; i++) {
    const idx = i + 1;
    const t = hasTimes ? times[idx] : idx;
    const d0 = delta[i], d1 = delta[i + 1], dd = delta2[i];
    const ev = { at: idx, ...(hasTimes ? { t } : {}), first_before: d0, first_after: d1, second_difference: dd };
    if (d0 < -tolerance && d1 > tolerance) events.push({ ...ev, type: 'turning_up' });
    else if (d0 > tolerance && d1 < -tolerance) events.push({ ...ev, type: 'turning_down' });
    if (dd > tolerance) events.push({ ...ev, type: 'convex_or_accelerating' });
    else if (dd < -tolerance) events.push({ ...ev, type: 'concave_or_decelerating' });
    else events.push({ ...ev, type: 'flat_second_difference' });
  }
  return {
    schema: 'dsh.change-diff/v1',
    n: values.length,
    delta,
    second_difference: delta2,
    ...(hasTimes ? { rate, curvature } : {}),
    events,
    tolerance,
    note: 'Finite differences only; events label arithmetic shape, not causes or predictions.',
  };
}

export function audit(a = {}) {
  const errors = [], warnings = [];
  const label = isStr(a.case) ? a.case : (isStr(a.system) ? a.system : null);
  if (!label) errors.push('missing case/system string');
  if (!isStr(a.time_index)) errors.push('missing time_index string');
  const tr = a.trajectory;
  if (!Array.isArray(tr) || tr.length < 2) errors.push('trajectory needs at least 2 nodes');
  else {
    const ts = new Set();
    tr.forEach((node, i) => {
      const at = `trajectory[${i}]`;
      if (!node || typeof node !== 'object') { errors.push(`${at}: not an object`); return; }
      for (const k of ['t', 'state', 'first_order', 'second_order', 'trigger']) if (!isStr(node[k])) errors.push(`${at}: missing non-empty ${k}`);
      if (!strArr(node.evidence).length) errors.push(`${at}: evidence must be a non-empty string or non-empty string[]`);
      if (isStr(node.t)) ts.add(node.t.trim());
      if (isStr(node.first_order) && isStr(node.second_order)) {
        const x = norm(node.first_order), y = norm(node.second_order);
        if (x.length && x === y) errors.push(`${at}: second_order is identical to first_order (not a second-order change)`);
        if (!/(second|二阶|turn|revers|inflect|acceler|deceler|invalid|reactivat|suspend|switch|candidate|recover|feedback|反转|翻转|转向|加速|减速|衰减|失效|再激活|暂挂|换候选|再观测|反馈|取消|恢复|放大|归零)/i.test(node.second_order)) {
          warnings.push(`${at}: second_order has no explicit change-of-change cue; check manually`);
        }
      }
    });
    if (ts.size < 2) errors.push('trajectory needs at least 2 distinct time points');
  }
  for (const k of ['counterfactuals', 'alternatives', 'falsifiers']) {
    if (!Array.isArray(a[k]) || !a[k].some(isStr)) errors.push(`${k} needs at least one non-empty string`);
  }
  return { schema: 'dsh.change-audit/v1', ok: errors.length === 0, errors, warnings, nodes: Array.isArray(tr) ? tr.length : 0 };
}
