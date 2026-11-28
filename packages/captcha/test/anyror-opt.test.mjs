import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBlockedHtml, describeBlockedHtml, isSinglePostBlockCandidate, extractAlertFromHtml, classifyFetchError } from '../runners/run-village-anyror.mjs';
import { classifyNetError, isHardDrop, hasInternet } from '../runners/net-check.mjs';
import { pickNextVillage, proxyForGroup, pickNextSlot } from '../runners/district-run.mjs';

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url));
const PY = join(PKG_DIR, '.venv/bin/python');
const INFER = join(PKG_DIR, 'pipeline/infer.py');
const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('isBlockedHtml and extractAlertFromHtml handle normal, WAF, and alert HTML', () => {
  assert.equal(isBlockedHtml('<title>Web Page Blocked</title><body>FortiWeb Attack</body>'), true);
  assert.match(describeBlockedHtml('<title>Web Page Blocked</title><body>FortiWeb Attack</body>'), /title="Web Page Blocked" snippet="FortiWeb Attack"/);
  assert.equal(isSinglePostBlockCandidate(500, '<title>The URL you requested has been blocked</title><body>Web Page Blocked</body>'), true);
  assert.equal(isSinglePostBlockCandidate(403, '<title>The URL you requested has been blocked</title>'), false);
  assert.equal(isSinglePostBlockCandidate(200, '<title>-: Any RoR @ Anywhere :-</title>'), false);
  assert.equal(isSinglePostBlockCandidate(500, '<title>Runtime Error</title><body>Server Error</body>'), false);
  assert.equal(isBlockedHtml('<title>Access Denied</title><body>blocked by policy</body>'), true);
  assert.equal(isBlockedHtml('<title>-: Any RoR @ Anywhere :-</title><body><div>Survey</div></body>'), false);

  const html = "<script>Sys.Application.add_init(function(){ alert('નોંધ મળેલ નથી\\nTry again'); });</script>";
  assert.equal(extractAlertFromHtml(html), 'નોંધ મળેલ નથી\nTry again');
  assert.equal(extractAlertFromHtml('<html><script>console.log(1)</script></html>'), '');

  assert.equal(classifyFetchError('TypeError: Failed to fetch'), 'drop');
  assert.equal(classifyFetchError('net::ERR_CONNECTION_RESET'), 'drop');
  assert.equal(classifyFetchError('net::ERR_INTERNET_DISCONNECTED'), 'offline');
  assert.equal(classifyFetchError('fetch timeout after 150 s'), 'offline');

  assert.equal(classifyNetError('net::ERR_NETWORK_CHANGED'), 'offline');
  assert.equal(classifyNetError('net::ERR_ADDRESS_UNREACHABLE'), 'offline');
  assert.equal(classifyNetError('net::ERR_CONNECTION_TIMED_OUT'), 'offline');
  assert.equal(classifyNetError('page.goto: Timeout 25000ms exceeded.'), 'offline');
  assert.equal(classifyNetError('something weird'), 'other');

  assert.equal(isHardDrop('net::ERR_CONNECTION_RESET'), true);
  assert.equal(isHardDrop('net::ERR_EMPTY_RESPONSE'), true);
  assert.equal(isHardDrop('net::ERR_CONNECTION_CLOSED'), true);
  assert.equal(isHardDrop('net::ERR_SSL_PROTOCOL_ERROR'), true);
  assert.equal(isHardDrop('net::ERR_NETWORK_CHANGED'), false);
  assert.equal(isHardDrop('net::ERR_INTERNET_DISCONNECTED'), false);
  assert.equal(isHardDrop('Timeout 25000ms exceeded'), false);
  assert.equal(isHardDrop('TypeError: Failed to fetch'), false);
});

test('hasInternet returns true on reachable TCP port and false when closed', async () => {
  const srv = createServer((s) => s.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    assert.equal(await hasInternet({ timeoutMs: 1000, targets: [['127.0.0.1', port]] }), true);
    await new Promise((r) => srv.close(r));
    assert.equal(await hasInternet({ timeoutMs: 500, targets: [['127.0.0.1', port]] }), false);
  } finally {
    if (srv.listening) srv.close();
  }
});

test('pickNextVillage prioritizes started villages, respects retry_after and maxPartial', () => {
  const now = Date.parse('2026-11-28T03:00:00Z');
  const villages = [
    { name: 'Untouched1', status: 'pending', surveys_done: 0, surveys_total: 100 },
    { name: 'StartedLow', status: 'pending', surveys_done: 20, surveys_total: 200 },
    { name: 'StartedHigh', status: 'pending', surveys_done: 150, surveys_total: 200 },
  ];
  assert.equal(pickNextVillage(villages, { now, maxPartial: 5 })?.name, 'StartedHigh');

  villages[2].retry_after = new Date(now + 600e3).toISOString();
  assert.equal(pickNextVillage(villages, { now, maxPartial: 5 })?.name, 'StartedLow');

  villages[1].status = 'running';
  // 2 partial villages (StartedLow running + StartedHigh resting) >= maxPartial 2 -> holds off starting Untouched1
  assert.equal(pickNextVillage(villages, { now, maxPartial: 2 }), null);
  // With higher cap, Untouched1 starts
  assert.equal(pickNextVillage(villages, { now, maxPartial: 3 })?.name, 'Untouched1');
  // skip excludes named villages even if started
  assert.equal(pickNextVillage(villages, { now, skip: new Set(['StartedHigh', 'Untouched1']), maxPartial: 5 }), null);
});

test('proxyForGroup and pickNextSlot handle multi-IP groups and per-group cooldowns', () => {
  const proxies = ['direct', 'socks5://127.0.0.1:1088'];
  assert.equal(proxyForGroup(1, proxies), '');
  assert.equal(proxyForGroup(2, proxies), 'socks5://127.0.0.1:1088');
  assert.equal(proxyForGroup(3, proxies), '');
  assert.equal(proxyForGroup(1, []), '');

  const now = Date.parse('2026-11-28T11:00:00Z');
  const cdFuture = new Date(now + 3600e3).toISOString();
  const cdPast = new Date(now - 60e3).toISOString();

  // g1 in cooldown -> skips k=1..4, picks k=5 (g=2)
  assert.deepEqual(pickNextSlot({
    targetWorkers: 8, workersPerChrome: 4, busyWorkers: new Set(), now,
    groupCooldowns: { 1: cdFuture }, groupTargets: { 1: 4, 2: 4 }, groupRunning: {},
  }), { k: 5, g: 2 });

  // g2 already has 3 running against cap 3 -> stops and returns null while g1 is cooling down
  assert.equal(pickNextSlot({
    targetWorkers: 8, workersPerChrome: 4, busyWorkers: new Set([5, 6, 7]), now,
    groupCooldowns: { 1: cdFuture }, groupTargets: { 1: 4, 2: 3 }, groupRunning: { 2: 3 },
  }), null);

  // g1 cooldown expired -> picks k=1 (g=1)
  assert.deepEqual(pickNextSlot({
    targetWorkers: 8, workersPerChrome: 4, busyWorkers: new Set([5, 6, 7, 8]), now,
    groupCooldowns: { 1: cdPast }, groupTargets: { 1: 4, 2: 4 }, groupRunning: { 2: 4 },
  }), { k: 1, g: 1 });
});

test('infer.py --unix-sock solves base64 PNG and unlinks socket on SIGTERM', async (t) => {
  if (!existsSync(PY)) return t.skip('captcha .venv not present');
  const dir = mkdtempSync(join(tmpdir(), 'sock-'));
  const sock = join(dir, 'solver.sock');
  const proc = spawn(PY, [INFER, '--unix-sock', sock, '--threads', '1'], {
    env: { ...process.env, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    for (let i = 0; i < 60 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(existsSync(sock), true, 'socket should exist');
    const resp = await new Promise((resolve, reject) => {
      const c = createConnection(sock);
      let buf = '';
      c.on('connect', () => c.write(`b64:${PNG_1X1_B64}\n`));
      c.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('\n')) { c.end(); resolve(buf.trim()); }
      });
      c.on('error', reject);
    });
    assert.match(resp, /^\d{6}\t\d+\.\d{4}$/);
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('exit', r));
    assert.equal(existsSync(sock), false, 'socket should be cleaned up on SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});
