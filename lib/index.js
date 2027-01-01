// DSH Host plugin for the Zhao engineering toolkit.
// Keeps the stateless deterministic calculator (`zhao_check`), the
// automatic short-term visual memory plus its control/fallback tool
// (`zhao_watch`), and the stateless session mirror (`zhao_mirror`).
// Ledger, verification-plan, Taihe domain-record, PNP and manual
// network/gist tools were removed in 0.19.0.
import { CHECK_OPS, CHECK_SCHEMAS } from './schema.js';
import { validateSchema } from './validate.js';
import { runCheck } from './check.js';
import { runVerify, VERIFY_OPS } from './taihe/verify/index.mjs';
import { feedbackForBatch, feedbackForSuccess } from './check-feedback.js';
import { MIRROR_DESCRIPTION, MIRROR_PARAMETERS, runMirror } from './mirror.js';
import { CLAIMS_DESCRIPTION, CLAIMS_PARAMETERS, createClaimBoard } from './claims.js';
import { HANDOFF_DESCRIPTION, HANDOFF_PARAMETERS, createHandoffBoard } from './handoff.js';
import { currentPreset, presetResolver } from './preset.js';
import {
  VISION_DEFAULTS,
  VISION_MAX_WATCH_FRAMES,
  VISION_OP_NAMES,
  createVisionMemory,
} from './vision.js';

export const name = 'tool-zhao';
// `[ANCHOR]` registers through systemPrompt.context, so the service must be declared.
export const inject = ['tools', 'systemPrompt'];

const ALL_CHECK_OPS = [...CHECK_OPS, ...VERIFY_OPS];

const CHECK_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    v: { type: 'object', additionalProperties: true },
    feedback: { type: 'object', additionalProperties: true },
    jobs: { type: 'integer' },
    failed: { type: 'integer' },
    results: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

const VISION_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    dropped: { type: 'integer' },
    view: { type: 'object', additionalProperties: true },
    frames: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

const MIRROR_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    facts: { type: 'object', additionalProperties: true },
    reflection: { type: 'object', additionalProperties: true },
    persisted: { type: 'boolean' },
    redacted: { type: 'boolean' },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

const CLAIMS_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    entry: { type: 'object', additionalProperties: true },
    entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
    persisted: { type: 'boolean' },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

const HANDOFF_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    text: { type: 'string' },
    error: { type: 'string' },
    op: { type: 'string' },
    recorded: { type: 'boolean' },
    verified: { type: 'boolean' },
    persisted: { type: 'boolean' },
    id: { type: 'string' },
    state: { type: 'string' },
    count: { type: 'integer' },
    removed: { type: 'integer' },
    entry: { type: 'object', additionalProperties: true },
    entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
    overlaps: { type: 'array', items: { type: 'object', additionalProperties: true } },
    hiddenOverlapCount: { type: 'integer' },
    evicted: { type: 'array', items: { type: 'object', additionalProperties: true } },
    hiddenEvictedCount: { type: 'integer' },
  },
  required: ['ok', 'text'],
  additionalProperties: true,
};

// Only these keys are read from the `handoff` block of the plugin config;
// `ctx` and `now` are never taken from configuration.
const HANDOFF_CONFIG_KEYS = ['visibility', 'ttlMs', 'maxReceipts', 'maxPerOwner', 'maxBoards', 'maxRenderEntries', 'maxChars'];

function handoffOptions(config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config.handoff : undefined;
  const options = {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) return options;
  for (const key of HANDOFF_CONFIG_KEYS) {
    if (source[key] !== undefined) options[key] = source[key];
  }
  return options;
}

const render = (_args, value) => [{ type: 'text', text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2) }];

function renderVision(_args, value) {
  if (value && value.op === 'watch' && Array.isArray(value.frames) && value.frames.length > 0) {
    const blocks = [{ type: 'text', text: typeof value.text === 'string' ? value.text : 'zhao_watch' }];
    value.frames.forEach((frame, index) => {
      const ageSec = Number.isFinite(frame?.ageMs) ? Math.max(0, Math.round(frame.ageMs / 1000)) : 0;
      const source = typeof frame?.source === 'string' ? frame.source : 'tool';
      blocks.push({
        type: 'text',
        text: `frame ${index + 1}/${value.frames.length} age=${ageSec}s source=${source} ${frame?.width ?? '?'}x${frame?.height ?? '?'}`,
      });
      if (frame?.attachment && typeof frame.attachment === 'object') {
        blocks.push({ type: 'image', attachment: frame.attachment });
      }
    });
    return blocks;
  }
  return render(_args, value);
}

const CHECK_PARAMETERS = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...ALL_CHECK_OPS], description: '单个核验 op；批量时改用 jobs。' },
    args: { type: 'object', description: '该核验 op 的参数对象。', additionalProperties: true },
    jobs: {
      type: 'array',
      maxItems: 50,
      description: '批量核验；每项 {op,args}，逐项返回 ok/err。',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string' },
          args: { type: 'object', additionalProperties: true },
        },
        required: ['op'],
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const VISION_PARAMETERS = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: [...VISION_OP_NAMES], description: 'map 看说明；status 看短期视觉帧列表；watch 回看最近图片；clear 清空当前会话短期帧。' },
    args: {
      type: 'object',
      description: `仅 watch 可选：limit（1–${VISION_MAX_WATCH_FRAMES}，默认 3）。`,
      additionalProperties: true,
    },
  },
  required: ['op'],
  additionalProperties: false,
};

const CHECK_DESCRIPTION = [
  '照 · 确定性计算器（无状态、无网络；继承太和 0.9.0 核验）：单调用 {op,args} 或批量 {jobs:[{op,args}]}。',
  'op ∈ bayes:update/calibration:score；math:eval/stats/unit/int/hash/date；logic:check/logic:syllogism；cipher:substitution；numeric:check；cite:check；code:check；claim:gate；risk:audit；team:plan；inference:check；change:lens/diff。',
  'math:eval 精确算术；logic:check{given,assert} 给 VALID/INVALID 与反例；logic:syllogism{premises[2],conclusion,existentialImport?} 检查三个词项的直言三段论并给反模型；cipher:substitution 检查候选单表替换的内部一致性（不证明明文或历史破译）；cite:check 做覆盖/数字/最高级核对；claim:gate 缺项只能 INCONCLUSIVE，可选 strict:true + scope{quantifier,domain}/source{kind} 强制声明范围与来源、缺项即 INCONCLUSIVE（只查自报字段，不验证声明真实）；risk:audit 看均值/胜率/最差损失；team:plan 只是团队规模启发式；inference:check 只查比量形式。',
  'bayes:update 用区间先验×似然区间给后验区间与方向；calibration:score 算 Brier/基线/skill。这些只检查/演示给定输入下的算术与模型，不验证输入概率、证据或结论真实性。',
  'numeric:check 对 ≤6×6 的有理数/小数矩阵做精确消元，给 rank/nullity/determinant、首个零空间向量，可核对 expectRank/expectNullity/expectInvertible/候选 witness；只对给定数字负责。',
  'code:check 默认静态；run:true 或 vectors 会在当前 OS 用户下执行代码/子进程，无沙箱，只用于受信开发检查。',
].join('\n');

const VISION_DESCRIPTION = [
  '照 · 短期视觉记忆（观看）：自动把当前会话工具结果与用户消息中的图像块登记为有界、按时间排序的视觉帧索引；只保存 DSH 附件引用，不复制字节、不落盘，TTL/帧数/字节上限到期自动移除，DSH 原始附件不删除。默认开启智能补帧：最近 1–2 帧若已从当前请求的消息中消失（如被压缩移除），会自动经 agent.inject 补到下一步；仍留在请求中或仅被 DSH 标记 offloaded 的图片不会重复注入。',
  `op ∈ ${VISION_OP_NAMES.join('/')}。watch 可带 args:{limit:1–${VISION_MAX_WATCH_FRAMES},默认3}，把最近 N 帧作为图片内容块返回给模型（需当前路由支持图片输入）；status 返回紧凑帧列表；clear 清空当前会话短期帧并阻止旧帧回填；map 看说明。`,
  `默认 ttl=${Math.round(VISION_DEFAULTS.ttlMs / 1000)}s、maxFrames=${VISION_DEFAULTS.maxFrames}、maxBytes=${Math.round(VISION_DEFAULTS.maxBytes / 1024 / 1024)}MiB、autoInject=${VISION_DEFAULTS.autoInject}（${VISION_DEFAULTS.autoInjectFrames} 帧，冷却 ${Math.round(VISION_DEFAULTS.autoInjectCooldownMs / 1000)}s）；仅登记实际出现的 image 块（如 CUA 截图、用户上传图或其他工具返回的图片），不生成图片；web_search 本身只返回文本来源。`,
].join('\n');

function normalizeInput(args) {
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function inputFailure(tool, message) {
  return { ok: false, error: 'ZHAO_INVALID_INPUT', text: `${tool} 未执行：${message}` };
}

function validationFailure(tool, op, errors) {
  const missing = [];
  const invalid = [];
  for (const error of errors) {
    if (/: required$/.test(error)) missing.push(error.replace(/^[^.]*\./, '').replace(/: required$/, ''));
    else invalid.push(error);
  }
  const detail = `${missing.length ? `缺少字段：${missing.join(', ')}。` : ''}${invalid.length ? `无效字段：${invalid.join('；')}。` : ''}`;
  return {
    ok: false,
    error: 'ZHAO_INVALID_INPUT',
    op,
    missing,
    invalid,
    text: `${tool} 未执行：op=${op} 输入不合规。${detail}`,
  };
}

async function executeCheck(rawArgs) {
  const raw = normalizeInput(rawArgs);
  for (const key of Object.keys(raw)) {
    if (key !== 'op' && key !== 'args' && key !== 'jobs') return inputFailure('zhao_check', `未知字段 ${key}；只接受 op/args 或 jobs。`);
  }
  const jobs = Array.isArray(raw.jobs) ? raw.jobs : null;
  if (jobs) {
    if (raw.op !== undefined || raw.args !== undefined) return inputFailure('zhao_check', 'jobs 与 op/args 不能同时提供。');
    if (jobs.length === 0 || jobs.length > 50) return inputFailure('zhao_check', 'jobs 必须为 1–50 项。');
    const results = [];
    for (let index = 0; index < jobs.length; index += 1) {
      const job = jobs[index];
      if (!job || typeof job !== 'object' || Array.isArray(job)) {
        results.push({ i: index, op: null, ok: false, err: 'job must be {op,args}' });
        continue;
      }
      const jobOp = String(job.op || '');
      const jobArgs = job.args && typeof job.args === 'object' && !Array.isArray(job.args) ? job.args : {};
      try {
        if (CHECK_OPS.includes(jobOp)) {
          results.push({ i: index, op: jobOp, ok: true, v: runCheck(jobOp, jobArgs) });
        } else if (VERIFY_OPS.includes(jobOp)) {
          results.push({ i: index, op: jobOp, ok: true, v: await runVerify(jobOp, jobArgs) });
        } else {
          results.push({ i: index, op: jobOp, ok: false, err: 'invalid op: ' + jobOp });
        }
      } catch (error) {
        results.push({ i: index, op: jobOp, ok: false, err: String(error?.message || error) });
      }
    }
    const failed = results.filter((entry) => !entry.ok).length;
    const out = { ok: failed === 0, jobs: jobs.length, failed, results };
    // Keep the legacy text byte-for-byte identical; feedback is structured
    // metadata attached after serialization, not extra model-facing prose.
    const text = JSON.stringify(out);
    for (const entry of results) {
      if (entry.ok === true) entry.feedback = feedbackForSuccess(entry.op, entry.v);
    }
    return { ...out, feedback: feedbackForBatch(results), text };
  }
  const op = raw.op;
  if (typeof op !== 'string' || !ALL_CHECK_OPS.includes(op)) return inputFailure('zhao_check', `无效 op。可用：${ALL_CHECK_OPS.join(', ')}。`);
  const opArgs = raw.args === undefined ? {} : raw.args;
  if (opArgs === null || typeof opArgs !== 'object' || Array.isArray(opArgs)) return inputFailure('zhao_check', 'args 必须是对象。');
  if (VERIFY_OPS.includes(op)) {
    try {
      const value = await runVerify(op, opArgs);
      return { ok: true, op, v: value, feedback: feedbackForSuccess(op, value), text: JSON.stringify(value) };
    } catch (error) {
      return { ok: false, op, error: 'ZHAO_CHECK_FAILED', text: `zhao_check 未通过：${String(error?.message || error)}` };
    }
  }
  const errors = validateSchema(CHECK_SCHEMAS[op], opArgs, 'args');
  if (errors.length) return validationFailure('zhao_check', op, errors);
  try {
    const value = runCheck(op, opArgs);
    return { ok: true, op, v: value, feedback: feedbackForSuccess(op, value), text: JSON.stringify(value, null, 2) };
  } catch (error) {
    return { ok: false, op, error: 'ZHAO_CHECK_FAILED', text: `zhao_check 未通过：${String(error?.message || error)}` };
  }
}

function executeVision(rawArgs, exec, vision) {
  const raw = normalizeInput(rawArgs);
  for (const key of Object.keys(raw)) {
    if (key !== 'op' && key !== 'args') return inputFailure('zhao_watch', `未知顶层字段 ${key}；只接受 op 与 args。`);
  }
  const op = raw.op;
  if (typeof op !== 'string' || !VISION_OP_NAMES.includes(op)) {
    return inputFailure('zhao_watch', `无效 op。可用：${VISION_OP_NAMES.join(', ')}。`);
  }
  if (raw.args !== undefined && (raw.args === null || typeof raw.args !== 'object' || Array.isArray(raw.args))) {
    return inputFailure('zhao_watch', 'args 必须是对象。');
  }
  const args = raw.args === undefined ? {} : raw.args;
  const allowedArgs = op === 'watch' ? ['limit'] : [];
  for (const key of Object.keys(args)) {
    if (!allowedArgs.includes(key)) return inputFailure('zhao_watch', `${op} 不接受 args 字段 ${key}。`);
  }
  let limit = 3;
  if (op === 'watch' && args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > VISION_MAX_WATCH_FRAMES) {
      return inputFailure('zhao_watch', `limit 必须是 1–${VISION_MAX_WATCH_FRAMES} 的整数。`);
    }
    limit = args.limit;
  }
  if (op === 'map') {
    return {
      ok: true,
      op,
      text: [
        'zhao_watch — 短期视觉记忆（当前会话；只存附件引用、按 TTL 自动过期）',
        `op ∈ ${VISION_OP_NAMES.join('/')}；watch 可选 args:{limit:1–${VISION_MAX_WATCH_FRAMES},默认3}，返回最近帧的图片内容块；status 查看紧凑帧列表；clear 清空当前会话短期帧并阻止旧帧回填。`,
        `智能补帧默认开启：仅当最近 ${VISION_DEFAULTS.autoInjectFrames} 帧中的图片已从当前请求消息里消失（如被压缩移除）时，才自动注入下一步；仍在请求中的图片或 DSH 标记 offloaded 的图片不会重复注入；每帧每次内存生命周期最多自动补一次，冷却 ${Math.round(VISION_DEFAULTS.autoInjectCooldownMs / 1000)}s。该注入会作为一条 zhao-visual 通知写入会话并消耗视觉 token；需要更强回看时再用 watch。`,
        `自动登记工具结果与用户消息中的 image 块（如 CUA 截图）；不生成图片。默认 ttl=${Math.round(VISION_DEFAULTS.ttlMs / 1000)}s、maxFrames=${VISION_DEFAULTS.maxFrames}、maxBytes=${Math.round(VISION_DEFAULTS.maxBytes / 1024 / 1024)}MiB，亦可配置。`,
        '边界：仅登记 DSH 附件引用，不复制字节、不落盘；DSH 原始附件仍由会话日志管理，不删除。watch 需要当前模型路由支持图片输入；web_search 本身只返回文本来源。',
      ].join('\n'),
    };
  }
  const session = exec?.agent?.session;
  if (!session || typeof session !== 'object') {
    return {
      ok: false,
      op,
      error: 'ZHAO_VISION_NO_SESSION',
      text: 'zhao_watch 需要当前会话上下文；map 可在无会话时使用。',
    };
  }
  try {
    if (op === 'status') return vision.status(session);
    if (op === 'watch') return vision.watch(session, { limit });
    return vision.clear(session);
  } catch (error) {
    return {
      ok: false,
      op,
      error: 'ZHAO_VISION_FAILED',
      text: `zhao_watch(${op}) 失败：${String(error?.message || error).slice(0, 160)}`,
    };
  }
}

export function apply(ctx, config = {}) {
  const vision = createVisionMemory(config?.vision ?? {}, { resolvePreset: presetResolver(ctx) });
  const claims = createClaimBoard();
  const handoff = createHandoffBoard({ ctx, ...handoffOptions(config) });
  const AUTO_TRIGGER_EVENTS = new Set(['tool/result', 'user/message', 'step/start', 'image/offload']);
  const pendingAuto = new Set();
  let autoStopped = false;
  const scheduleAutoRehydrate = (session) => {
    if (autoStopped || !vision.config.autoInject || typeof queueMicrotask !== 'function') return;
    const key = typeof session?.id === 'string' ? session.id : undefined;
    if (!key || pendingAuto.has(key)) return;
    pendingAuto.add(key);
    queueMicrotask(() => {
      pendingAuto.delete(key);
      if (autoStopped) return;
      try {
        const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
        const agent = agents && typeof agents.get === 'function' ? agents.get(key) : undefined;
        if (!agent || typeof agent.inject !== 'function') return;
        vision.autoRehydrate(session, agent);
      } catch {
        // Auto-recall is best-effort and must never affect the session feed.
      }
    });
  };

  const definitions = [
    {
      name: 'zhao_check',
      description: CHECK_DESCRIPTION,
      parameters: CHECK_PARAMETERS,
      isConcurrencySafe: () => true,
      execute: (args) => executeCheck(args),
    },
    {
      name: 'zhao_watch',
      description: VISION_DESCRIPTION,
      parameters: VISION_PARAMETERS,
      isConcurrencySafe: () => true,
      execute: (args, exec) => executeVision(args, exec, vision),
    },
    {
      name: 'zhao_mirror',
      description: MIRROR_DESCRIPTION,
      parameters: MIRROR_PARAMETERS,
      isConcurrencySafe: () => true,
      execute: (args, exec) => runMirror(args, {
        session: exec?.agent?.session,
        preset: currentPreset(ctx, exec?.agent?.session),
        nowMs: Date.now(),
      }),
    },
    {
      name: 'zhao_claims',
      description: CLAIMS_DESCRIPTION,
      parameters: CLAIMS_PARAMETERS,
      isConcurrencySafe: () => true,
      execute: (args, exec) => claims.execute(args, exec?.agent?.session),
    },
    {
      name: 'zhao_handoff',
      description: HANDOFF_DESCRIPTION,
      parameters: HANDOFF_PARAMETERS,
      isConcurrencySafe: () => true,
      execute: (args, exec) => handoff.execute(args, exec?.agent),
    },
  ];

  const disposers = [];
  const listenerDisposers = [];
  const cleanup = () => {
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch { /* continue cleanup */ }
    }
    for (let index = listenerDisposers.length - 1; index >= 0; index -= 1) {
      try { listenerDisposers[index](); } catch { /* continue cleanup */ }
    }
    disposers.length = 0;
    listenerDisposers.length = 0;
    autoStopped = true;
    pendingAuto.clear();
    vision.dispose();
    handoff.dispose();
  };
  try {
    if (typeof ctx?.on === 'function') {
      const offResult = ctx.on('tools/result', (exec, result) => {
        try {
          vision.captureToolResult(exec, result);
        } catch {
          // Observation must never affect tool dispatch.
        }
      });
      if (typeof offResult === 'function') listenerDisposers.push(offResult);
      const offEvent = ctx.on('session/event', (session, event) => {
        try {
          if (event?.type === 'user/message') {
            vision.captureUserMessage(session, event.data, event.time, event.seq);
          }
          if (AUTO_TRIGGER_EVENTS.has(event?.type)) scheduleAutoRehydrate(session);
        } catch {
          // Observation must never affect the session feed.
        }
      });
      if (typeof offEvent === 'function') listenerDisposers.push(offEvent);
      const offDisposed = ctx.on('session/disposed', (session) => {
        try {
          vision.forget(session);
        } catch {
          // Best-effort memory cleanup.
        }
        try {
          handoff.forget(session);
        } catch {
          // Best-effort memory cleanup.
        }
      });
      if (typeof offDisposed === 'function') listenerDisposers.push(offDisposed);
      // 0.12.0 host lifecycle annotations for handoff receipts. DSH dispatches
      // subagent/start and subagent/end on the subagent tree-root carrier, so
      // this root-scoped listener hears every child in its tree. Observation
      // only: failures are swallowed and never affect dispatch or the board.
      const offSubagentStart = ctx.on('subagent/start', (info) => {
        try {
          handoff.noteRunStarted(info);
        } catch {
          // Lifecycle annotation is best-effort.
        }
      });
      if (typeof offSubagentStart === 'function') listenerDisposers.push(offSubagentStart);
      const offSubagentEnd = ctx.on('subagent/end', (info) => {
        try {
          handoff.noteRunEnded(info);
        } catch {
          // Lifecycle annotation is best-effort.
        }
      });
      if (typeof offSubagentEnd === 'function') listenerDisposers.push(offSubagentEnd);
    }
    for (const definition of definitions) {
      const dispose = ctx.tools.register({
        ...definition,
        host: 'bound',
        output: {
          schema: definition.name === 'zhao_check'
            ? CHECK_OUTPUT
            : definition.name === 'zhao_watch'
              ? VISION_OUTPUT
              : definition.name === 'zhao_mirror'
                ? MIRROR_OUTPUT
                : definition.name === 'zhao_handoff' ? HANDOFF_OUTPUT : CLAIMS_OUTPUT,
          render: definition.name === 'zhao_watch' ? renderVision : render,
        },
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    if (typeof ctx?.systemPrompt?.context === 'function') {
      const disposeAnchor = ctx.systemPrompt.context({
        name: 'zhao:anchor',
        order: 238,
        required: false,
        interpolate: false,
        text: ({ session }) => claims.render(session),
      });
      if (typeof disposeAnchor === 'function') disposers.push(disposeAnchor);
      const disposeHandoffCard = ctx.systemPrompt.context({
        name: 'zhao:handoff',
        order: 239,
        required: false,
        interpolate: false,
        text: ({ session }) => handoff.render(session),
      });
      if (typeof disposeHandoffCard === 'function') disposers.push(disposeHandoffCard);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
