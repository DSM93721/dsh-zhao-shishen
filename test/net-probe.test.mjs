import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NET_DEFAULTS,
  clearLatestNetSample,
  createNetMonitor,
  formatNetLine,
  formatNetSummary,
  latestNetSample,
  normalizeNetOptions,
  normalizeNetToolOptions,
  probeNetwork,
  setLatestNetSample,
} from '../lib/net-probe.js';

test('network probe options have bounded defaults and reject unsafe inputs', () => {
  assert.deepEqual(normalizeNetOptions({}), { ...NET_DEFAULTS });
  assert.throws(() => normalizeNetOptions({ host: 'https://api.deepseek.com' }), /host/);
  assert.throws(() => normalizeNetOptions({ host: 'bad host' }), /host/);
  assert.throws(() => normalizeNetOptions({ port: 0 }), /port/);
  assert.throws(() => normalizeNetOptions({ samples: 9 }), /samples/);
  assert.throws(() => normalizeNetOptions({ timeoutMs: 50 }), /timeoutMs/);
  assert.throws(() => normalizeNetOptions({ gapMs: 1001 }), /gapMs/);
  assert.throws(() => normalizeNetOptions({ refreshMs: 1000 }), /refreshMs/);
  assert.throws(() => normalizeNetOptions({ extra: 1 }), /unknown option/);
  assert.throws(() => normalizeNetToolOptions({ refreshMs: 5000 }), /unknown option/);
});

test('probeNetwork summarizes stable, jittery, slow and down links', async () => {
  const sequence = (items) => async () => items.shift();
  const stable = await probeNetwork(
    { samples: 3, gapMs: 0, timeoutMs: 200 },
    sequence([{ ok: true, ms: 40 }, { ok: true, ms: 42 }, { ok: true, ms: 44 }]),
  );
  assert.equal(stable.status, 'ok');
  assert.equal(stable.avgRttMs, 42);
  assert.equal(stable.jitterMs, 2);
  assert.equal(stable.lossPct, 0);

  const jittery = await probeNetwork(
    { samples: 3, gapMs: 0, timeoutMs: 200 },
    sequence([{ ok: true, ms: 20 }, { ok: true, ms: 30 }, { ok: false, ms: null }]),
  );
  assert.equal(jittery.status, 'jittery');
  assert.equal(jittery.avgRttMs, 25);
  assert.equal(jittery.jitterMs, 10);
  assert.equal(jittery.lossPct, 33);
  assert.equal(jittery.okCount, 2);
  assert.equal(jittery.failCount, 1);

  const slow = await probeNetwork(
    { samples: 3, gapMs: 0, timeoutMs: 200 },
    sequence([{ ok: true, ms: 450 }, { ok: true, ms: 460 }, { ok: true, ms: 470 }]),
  );
  assert.equal(slow.status, 'slow');
  assert.equal(slow.avgRttMs, 460);
  assert.equal(slow.jitterMs, 10);

  const down = await probeNetwork(
    { samples: 2, gapMs: 0, timeoutMs: 200 },
    async () => ({ ok: false, ms: null }),
  );
  assert.equal(down.status, 'down');
  assert.equal(down.avgRttMs, null);
  assert.equal(down.lossPct, 100);
  assert.equal(down.okCount, 0);
});

test('network summary format stays compact, readable and bounded', () => {
  assert.equal(
    formatNetLine({ status: 'ok', avgRttMs: 42, jitterMs: 6, lossPct: 0 }),
    'net=ok rtt=42ms jitter=6ms',
  );
  assert.equal(
    formatNetLine({ status: 'jittery', avgRttMs: 65, jitterMs: 41, lossPct: 33 }),
    'net=jittery rtt=65ms jitter=41ms loss=33%',
  );
  assert.equal(formatNetLine({ status: 'down', avgRttMs: null, jitterMs: 0, lossPct: 100 }), 'net=down');
  assert.equal(formatNetLine(null), '');
  const summary = formatNetSummary({
    status: 'ok', avgRttMs: 42, jitterMs: 6, lossPct: 0,
    host: 'api.deepseek.com', port: 443, samples: 3, okCount: 3,
  });
  assert.match(summary, /^net=ok rtt=42ms jitter=6ms$/m);
  assert.match(summary, /target=api\.deepseek\.com:443/);
  assert.match(summary, /no payload/);
});

test('network monitor caches the latest sample and stops its timer on dispose', async () => {
  const sample = {
    host: 'api.deepseek.com', port: 443, samples: 3, okCount: 3,
    failCount: 0, lossPct: 0, avgRttMs: 42, jitterMs: 6, status: 'ok', at: 1,
  };
  let calls = 0;
  let cleared = false;
  const timer = { unref() { this.unrefd = true; } };
  clearLatestNetSample();
  const monitor = createNetMonitor({ refreshMs: 5000 }, {
    probe: async () => {
      calls += 1;
      return sample;
    },
    setInterval: (fn, ms) => {
      assert.equal(ms, 5000);
      return timer;
    },
    clearInterval: (value) => { cleared = value === timer; },
  });
  await monitor.refresh();
  assert.equal(calls, 1);
  assert.equal(latestNetSample(), sample);
  assert.equal(monitor.latest(), sample);
  assert.equal(timer.unrefd, true);
  monitor.dispose();
  assert.equal(cleared, true);
  await monitor.refresh();
  assert.equal(calls, 1);
  clearLatestNetSample();
  assert.equal(latestNetSample(), null);
  setLatestNetSample(null);
  assert.equal(latestNetSample(), null);
});
