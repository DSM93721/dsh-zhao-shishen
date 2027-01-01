// claim:gate — fail-closed conjunction gate for evidence claims.
// PASS only when every required criterion and every declared/required anchor passes.
// Missing required evidence is INCONCLUSIVE, never promoted to PASS.

const TOP_KEYS = new Set(['claim', 'criteria', 'requiredIds']);
const CRIT_KEYS = new Set([
  'id', 'required', 'pass', 'mode', 'value', 'threshold', 'than', 'target', 'tolerance',
  'anchorPass', 'anchorRequired', 'note',
]);
const MODES = new Set(['min', 'max', 'greater', 'less', 'within']);
const MAX_CRITERIA = 128;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isBool = (v) => typeof v === 'boolean';
const has = (o, k) => Object.hasOwn(o, k);

function fail(message) { throw new Error('claim:gate ' + message); }
function checkKeys(obj, allowed, where) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) fail(where + ' 必须是对象');
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length) fail(where + ' 未知参数: ' + unknown.join(', '));
}
function checkId(id, where) {
  if (typeof id !== 'string' || !id.trim()) fail(where + ' 缺非空字符串 id');
  if ([...id].length > 80) fail(where + ' id 超过 80 字符');
  return id;
}

function testSpec(c, id) {
  const hasPass = has(c, 'pass');
  const hasMode = has(c, 'mode');
  if (hasPass && hasMode) fail('[' + id + '] pass 与 mode 不能同时提供');
  if (hasPass) {
    if (c.pass === null) {
      return { mode: 'bool', status: 'MISSING', reason: 'pass 为 null：结果缺失' };
    }
    if (!isBool(c.pass)) fail('[' + id + '] pass 必须是 boolean 或 null');
    return {
      mode: 'bool', pass: c.pass, status: c.pass ? 'PASS' : 'FAIL',
      reason: c.pass ? '传入 pass=true' : '传入 pass=false',
    };
  }
  if (!hasMode) return { mode: 'none', status: 'MISSING', reason: '未给 pass 或 mode' };
  if (!MODES.has(c.mode)) fail('[' + id + '] mode 只能是 min|max|greater|less|within');
  if (c.value === null || c.value === undefined) {
    return { mode: c.mode, status: 'MISSING', reason: 'value 缺失' };
  }
  if (!isNum(c.value)) fail('[' + id + '] value 必须是有限 number');
  const base = { mode: c.mode, value: c.value };
  if (c.mode === 'min' || c.mode === 'max') {
    if (!isNum(c.threshold)) fail('[' + id + '] mode=' + c.mode + ' 需要有限 number threshold');
    const pass = c.mode === 'min' ? c.value >= c.threshold : c.value <= c.threshold;
    return {
      ...base, threshold: c.threshold, pass, status: pass ? 'PASS' : 'FAIL',
      reason: c.value + (pass ? (c.mode === 'min' ? ' >= ' : ' <= ') : (c.mode === 'min' ? ' < ' : ' > ')) + c.threshold,
    };
  }
  if (c.mode === 'greater' || c.mode === 'less') {
    if (!isNum(c.than)) fail('[' + id + '] mode=' + c.mode + ' 需要有限 number than');
    const pass = c.mode === 'greater' ? c.value > c.than : c.value < c.than;
    return {
      ...base, than: c.than, pass, status: pass ? 'PASS' : 'FAIL',
      reason: c.value + (pass ? (c.mode === 'greater' ? ' > ' : ' < ') : (c.mode === 'greater' ? ' <= ' : ' >= ')) + c.than,
    };
  }
  if (!isNum(c.target)) fail('[' + id + '] mode=within 需要有限 number target');
  if (!isNum(c.tolerance) || c.tolerance < 0) fail('[' + id + '] mode=within 需要 tolerance >= 0');
  const delta = Math.abs(c.value - c.target);
  const pass = delta <= c.tolerance;
  return {
    ...base, target: c.target, tolerance: c.tolerance, delta, pass, status: pass ? 'PASS' : 'FAIL',
    reason: '|' + c.value + ' - ' + c.target + '| = ' + delta + (pass ? ' <= ' : ' > ') + c.tolerance + '（双边）',
  };
}

function anchorSpec(c, id) {
  if (has(c, 'anchorRequired') && !isBool(c.anchorRequired)) fail('[' + id + '] anchorRequired 必须是 boolean');
  const required = c.anchorRequired === true;
  if (!has(c, 'anchorPass')) {
    return required
      ? { status: 'MISSING', required, reason: '声明 anchorRequired=true 但未给 anchorPass' }
      : { status: 'NOT_REQUIRED', required, reason: '未声明基准锚' };
  }
  if (c.anchorPass === null) return { status: 'MISSING', required, reason: 'anchorPass 为 null：基准锚缺失' };
  if (!isBool(c.anchorPass)) fail('[' + id + '] anchorPass 必须是 boolean 或 null');
  return {
    status: c.anchorPass ? 'PASS' : 'FAIL', required, pass: c.anchorPass,
    reason: c.anchorPass ? '基准锚方向通过' : '基准锚方向失败，否决该判据',
  };
}

export function gate({ claim, criteria, requiredIds } = {}) {
  checkKeys(arguments[0] || {}, TOP_KEYS, '入参');
  if (claim !== undefined && (typeof claim !== 'string' || claim.length > 500)) fail('claim 必须是 ≤500 字符字符串');
  if (!Array.isArray(criteria) || criteria.length === 0) fail('criteria 必须是非空数组');
  if (criteria.length > MAX_CRITERIA) fail('criteria 超过上限 ' + MAX_CRITERIA);

  const forcedRequired = new Set();
  if (requiredIds !== undefined) {
    if (!Array.isArray(requiredIds) || requiredIds.length === 0) fail('requiredIds 必须是非空字符串数组');
    for (const id of requiredIds) {
      const clean = checkId(id, 'requiredIds');
      if (forcedRequired.has(clean)) fail('requiredIds 中 id 重复: ' + clean);
      forcedRequired.add(clean);
    }
  }
  const seen = new Set();
  const parsed = criteria.map((c, i) => {
    checkKeys(c, CRIT_KEYS, 'criteria[' + i + ']');
    const id = checkId(c.id, 'criteria[' + i + ']');
    if (seen.has(id)) fail('criteria 中 id 重复: ' + id);
    seen.add(id);
    if (has(c, 'required') && !isBool(c.required)) fail('[' + id + '] required 必须是 boolean');
    if (has(c, 'note') && typeof c.note !== 'string') fail('[' + id + '] note 必须是字符串');
    const required = forcedRequired.has(id) || c.required !== false;
    return { id, required, note: c.note, test: testSpec(c, id), anchor: anchorSpec(c, id) };
  });
  for (const id of forcedRequired) {
    if (!seen.has(id)) {
      parsed.push({
        id, required: true, declaredMissing: true,
        test: { mode: 'none', status: 'MISSING', reason: 'requiredIds 声明但 criteria[] 未提供' },
        anchor: { status: 'NOT_REQUIRED', required: false, reason: '无 criterion 可挂基准锚' },
      });
    }
  }

  const rows = parsed.map((x) => {
    let status = 'PASS';
    if (x.test.status === 'FAIL' || x.anchor.status === 'FAIL') status = 'FAIL';
    else if (x.test.status === 'MISSING' || x.anchor.status === 'MISSING') status = 'MISSING';
    else if (x.test.status !== 'PASS') status = 'MISSING';
    const failedParts = [];
    if (x.test.status === 'FAIL') failedParts.push('test: ' + x.test.reason);
    if (x.anchor.status === 'FAIL') failedParts.push('anchor: ' + x.anchor.reason);
    const missingParts = [];
    if (x.test.status === 'MISSING') missingParts.push('test: ' + x.test.reason);
    if (x.anchor.status === 'MISSING') missingParts.push('anchor: ' + x.anchor.reason);
    return {
      ...x, status,
      reason: status === 'FAIL' ? failedParts.join('; ') : status === 'MISSING' ? missingParts.join('; ') : 'required evidence passed',
    };
  });

  const req = rows.filter((x) => x.required);
  const opt = rows.filter((x) => !x.required);
  const passedRequired = req.filter((x) => x.status === 'PASS').length;
  const failedRequired = req.filter((x) => x.status === 'FAIL').length;
  const missingRequired = req.filter((x) => x.status === 'MISSING').length;
  const optionalFailed = opt.filter((x) => x.status === 'FAIL').length;
  const blockers = rows.filter((x) => x.required && x.status !== 'PASS').map((x) => '[' + x.id + '] ' + x.status + ': ' + x.reason);
  const warnings = opt.filter((x) => x.status !== 'PASS').map((x) => '[' + x.id + '] optional ' + x.status + ': ' + x.reason);
  const verdict = failedRequired > 0 ? 'FAIL' : missingRequired > 0 ? 'INCONCLUSIVE' : 'PASS';
  const anchors = {
    checked: rows.filter((x) => x.anchor.status === 'PASS' || x.anchor.status === 'FAIL').length,
    passed: rows.filter((x) => x.anchor.status === 'PASS').length,
    failed: rows.filter((x) => x.anchor.status === 'FAIL').length,
    missingRequired: rows.filter((x) => x.anchor.status === 'MISSING').length,
  };
  return {
    claim: claim ?? null, verdict, status: verdict,
    rule: 'PASS iff every required criterion and declared/required anchor passes; FAIL on any required failure; INCONCLUSIVE on any required missing item; partial passes never promote to PASS',
    required: { total: req.length, passed: passedRequired, failed: failedRequired, missing: missingRequired },
    optional: { total: opt.length, failed: optionalFailed },
    anchors,
    criteria: rows.map((x) => ({
      id: x.id, required: x.required, status: x.status, reason: x.reason,
      ...(x.note !== undefined ? { note: x.note } : {}),
      test: x.test, anchor: x.anchor,
    })),
    blockers, warnings,
    next: verdict === 'PASS' ? 'claim may be promoted at the stated scope' : 'resolve blockers and rerun; do not report PASS while blockers remain',
  };
}
