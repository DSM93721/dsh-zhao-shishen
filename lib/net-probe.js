// Lightweight network-fluctuation probe for Zhao Shishen.
// It measures a few TCP handshakes to one endpoint (no application payload),
// summarizes reachability/RTT/jitter/loss, and caches the latest sample for the
// compact `net=` line in zhao:env. A failed probe is a valid observation.
import net from 'node:net';
import { performance } from 'node:perf_hooks';

export const NET_OP_NAMES = Object.freeze(['map', 'probe', 'status']);

export const NET_DEFAULTS = Object.freeze({
  host: 'api.deepseek.com',
  port: 443,
  samples: 3,
  timeoutMs: 800,
  gapMs: 120,
  refreshMs: 60000,
});

const NET_OPTION_KEYS = Object.freeze(['host', 'port', 'samples', 'timeoutMs', 'gapMs', 'refreshMs']);
const TOOL_OPTION_KEYS = Object.freeze(['host', 'port', 'samples', 'timeoutMs', 'gapMs']);

let latestSample = null;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function integerInRange(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`zhao_net: ${name} must be an integer from ${min} to ${max}`);
  }
}

export function normalizeNetOptions(raw = {}, allowedKeys = NET_OPTION_KEYS) {
  if (!isObject(raw)) throw new TypeError('zhao_net: options must be an object');
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new TypeError(`zhao_net: unknown option ${key}`);
  }
  const host = raw.host === undefined ? NET_DEFAULTS.host : raw.host;
  if (typeof host !== 'string' || host.trim().length === 0 || host.length > 253
    || /[\s/?#@]/.test(host)) {
    throw new TypeError('zhao_net: host must be a bare hostname or IP');
  }
  const port = raw.port === undefined ? NET_DEFAULTS.port : raw.port;
  integerInRange(port, 'port', 1, 65535);
  const samples = raw.samples === undefined ? NET_DEFAULTS.samples : raw.samples;
  integerInRange(samples, 'samples', 1, 8);
  const timeoutMs = raw.timeoutMs === undefined ? NET_DEFAULTS.timeoutMs : raw.timeoutMs;
  integerInRange(timeoutMs, 'timeoutMs', 100, 5000);
  const gapMs = raw.gapMs === undefined ? NET_DEFAULTS.gapMs : raw.gapMs;
  integerInRange(gapMs, 'gapMs', 0, 1000);
  const refreshMs = raw.refreshMs === undefined ? NET_DEFAULTS.refreshMs : raw.refreshMs;
  integerInRange(refreshMs, 'refreshMs', 5000, 600000);
  return { host: host.trim(), port, samples, timeoutMs, gapMs, refreshMs };
}

export function normalizeNetToolOptions(raw = {}) {
  return normalizeNetOptions(raw, TOOL_OPTION_KEYS);
}

function errorCode(error) {
  if (typeof error === 'string' && error) return error.slice(0, 40);
  if (error && typeof error.code === 'string') return error.code.slice(0, 40);
  if (error && typeof error.message === 'string') return error.message.slice(0, 40);
  return 'ERROR';
}

export function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let socket;
    const finish = (ok, error) => {
      if (settled) return;
      settled = true;
      if (socket) {
        socket.removeAllListeners();
        try { socket.destroy(); } catch { /* ignore cleanup failure */ }
      }
      resolve({
        ok,
        ms: ok ? Math.max(0, Math.round(performance.now() - started)) : null,
        ...(error ? { error: errorCode(error) } : {}),
      });
    };
    try {
      socket = net.createConnection({ host, port });
    } catch (error) {
      finish(false, error);
      return;
    }
    socket.setTimeout(timeoutMs, () => finish(false, 'ETIMEDOUT'));
    socket.once('connect', () => finish(true));
    socket.once('error', (error) => finish(false, error));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function probeNetwork(rawOptions = {}, connect = tcpConnect) {
  const options = normalizeNetOptions(rawOptions);
  if (typeof connect !== 'function') throw new TypeError('zhao_net: connect must be a function');
  const okRtts = [];
  let failed = 0;
  for (let index = 0; index < options.samples; index += 1) {
    let result;
    try {
      result = await connect(options.host, options.port, options.timeoutMs);
    } catch {
      result = { ok: false, ms: null };
    }
    if (result?.ok && Number.isFinite(result.ms)) {
      okRtts.push(Math.max(0, Math.round(result.ms)));
    } else {
      failed += 1;
    }
    if (index < options.samples - 1 && options.gapMs > 0) await sleep(options.gapMs);
  }
  const okCount = okRtts.length;
  const avgRttMs = okCount > 0 ? Math.round(okRtts.reduce((sum, value) => sum + value, 0) / okCount) : null;
  const jitterMs = okCount > 1
    ? Math.round(okRtts.slice(1).reduce((sum, value, index) => sum + Math.abs(value - okRtts[index]), 0) / (okCount - 1))
    : 0;
  const lossPct = Math.round((failed / options.samples) * 100);
  let status = 'ok';
  if (okCount === 0) status = 'down';
  else if (lossPct > 0 || jitterMs >= 35) status = 'jittery';
  else if (avgRttMs >= 400) status = 'slow';
  return {
    host: options.host,
    port: options.port,
    samples: options.samples,
    okCount,
    failCount: failed,
    lossPct,
    avgRttMs,
    jitterMs,
    status,
    at: Date.now(),
  };
}

export function formatNetLine(sample) {
  if (!isObject(sample) || typeof sample.status !== 'string') return '';
  if (sample.status === 'down') return 'net=down';
  if (!Number.isFinite(sample.avgRttMs) || !Number.isFinite(sample.jitterMs)) return '';
  let line = `net=${sample.status} rtt=${Math.round(sample.avgRttMs)}ms jitter=${Math.round(sample.jitterMs)}ms`;
  if (Number.isFinite(sample.lossPct) && sample.lossPct > 0) line += ` loss=${Math.round(sample.lossPct)}%`;
  return line;
}

export function formatNetSummary(sample) {
  const line = formatNetLine(sample);
  if (!line) return '';
  const target = `${sample.host}:${sample.port}`;
  return `${line}\ntarget=${target} samples=${sample.samples} ok=${sample.okCount} loss=${sample.lossPct}%\nnote=tcp-connect only; no payload; transient probe`;
}

export function latestNetSample() {
  return latestSample;
}

export function setLatestNetSample(sample) {
  latestSample = isObject(sample) ? sample : null;
  return latestSample;
}

export function clearLatestNetSample() {
  latestSample = null;
}

export function createNetMonitor(rawOptions = {}, dependencies = {}) {
  const options = normalizeNetOptions(rawOptions);
  const probe = typeof dependencies.probe === 'function' ? dependencies.probe : probeNetwork;
  const timerApi = typeof dependencies.setInterval === 'function' ? dependencies.setInterval : setInterval;
  const clearTimerApi = typeof dependencies.clearInterval === 'function' ? dependencies.clearInterval : clearInterval;
  let disposed = false;
  let inflight = null;

  const refresh = () => {
    if (disposed) return Promise.resolve(latestSample);
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(() => probe(options))
      .then((sample) => (disposed ? latestSample : setLatestNetSample(sample)))
      .catch(() => null)
      .finally(() => { inflight = null; });
    return inflight;
  };

  void refresh();
  const timer = timerApi(() => { void refresh(); }, options.refreshMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    refresh,
    latest: () => latestSample,
    dispose() {
      if (disposed) return;
      disposed = true;
      try { clearTimerApi(timer); } catch { /* ignore cleanup failure */ }
    },
  };
}
