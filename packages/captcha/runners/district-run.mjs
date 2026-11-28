#!/usr/bin/env node
// District-wide parallel orchestrator for the AnyRoR village runner (run-village-anyror.mjs via
// village-loop.sh --once): every village of Anand (15) and Kheda (16), N at a time, sharing one
// Xvfb (:90), one single-thread Unix-socket solver, and one headed Chrome per --workers-per-chrome
// workers via CDP (isolated BrowserContexts), so nothing ever opens on the desktop.
//
//   setsid nohup node packages/captcha/runners/district-run.mjs --workers=8 >/dev/null 2>&1 &
//   node packages/captcha/runners/district-run.mjs --status      # one screen, no side effects
//   node packages/captcha/runners/district-run.mjs --dry         # queue plan + first assignments
//   node packages/captcha/runners/district-run.mjs --stop        # drain: kill loops (not runners), wait for runners, exit
//   node packages/captcha/runners/district-run.mjs --stop --now  # also SIGTERM the node runners
//
// Options: --workers=N (persisted; changeable on restart) · --only=Name[,Name] · --skip=Name[,Name] ·
//   --runner-arg=<flag> (repeatable, or everything after `--`: passed to the loop/runner, e.g. --max=3) ·
//   --stagger=SEC (min gap between two launches, default 30) · --display=N (default 90) ·
//   --workers-per-chrome=N (default 4) · --proxy=<url> · --proxies=<p1,p2,...> (e.g. direct,socks5://127.0.0.1:1088) ·
//   --isolated-chrome · --legacy-loop · --clear-halt · --no-offload · --offload-existing.
//
// Multi-IP (--proxies with >1 entry): each Chrome group g uses PROXIES[(g-1) % len] and tracks its own
//   3 h WAF cooldown and per-group worker cap independently, so one IP cooling down does not stop another.
//
// Zero-idle rotation: after a 300-survey session finishes cleanly (code 0, remaining > 0), the
// village rests 15–25 min while the worker slot immediately picks up the next village (started
// villages prioritized over untouched ones).
// WAF (loop exit 3): blocks.log line, 3 h global cooldown (nothing new starts; live loops are left
//   alone), worker target -> max(1, N-2). More than 3 blocks in 24 h -> output/_district/HALT.
//   Several loops exiting 3 inside one cooldown count as one block event.
// Site/network down (loop exit 4): 15 min global site pause (no new launches, no attempt burned).
// Single-POST WAF signature block with clean GET probe (loop exit 6): rest ONLY that village (60m, or 6h on 3rd) without penalizing its IP group.
// Other non-zero exit: retry the village after 30 min, failed after 3 attempts.
// Village finished -> drive-offload.sh <Name> <DISTRICT_EN> <Taluka_en> in the background, one at a time.
// Disk: < 12 GB free on the repo filesystem -> no new villages.
// Files: output/_district/{queue.json, orchestrator.log, blocks.log, HALT, orchestrator.lock, orchestrator.pid, solver.sock, w<k>.out}
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, appendFileSync, openSync,
  statSync, cpSync, unlinkSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO } from '../../core/repo-root.mjs';
import { hasInternet } from './net-check.mjs';

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const ROOT = REPO;
const OUT = join(ROOT, 'output');
const D = join(OUT, '_district');
const STATE_DIR = join(OUT, '_village-state');
const QUEUE = join(D, 'queue.json');
const LOG = join(D, 'orchestrator.log');
const BLOCKS = join(D, 'blocks.log');
const HALT = join(D, 'HALT');
const LOCK = join(D, 'orchestrator.lock');
const PIDF = join(D, 'orchestrator.pid');
const SOLVER_SOCK = join(D, 'solver.sock');
const LOOP = join(ROOT, 'packages/captcha/runners/village-loop.sh');
const OFFLOAD = join(ROOT, 'packages/captcha/runners/drive-offload.sh');
const PY = join(ROOT, 'packages/captcha/.venv/bin/python');
const INFER = join(ROOT, 'packages/captcha/pipeline/infer.py');
const CASCADES = ['apps/android/app/src/main/assets/cascade/anand_15.json', 'apps/android/app/src/main/assets/cascade/16.json'];
const BASE_PROFILE = '.chrome-profile-anyror-auto';
const CHROME_BIN = process.env.ANYROR_CHROME_BIN || '/opt/google/chrome/chrome';
const DEFAULT_CHROME_ARGS = '--disable-gpu --disable-extensions --mute-audio --renderer-process-limit=2 --disable-background-networking --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-sync --ozone-platform=x11';

const H = 3600e3, MIN = 60e3;
const COOLDOWN_MS = 3 * H, RETRY_MS = 30 * MIN, MAX_ATTEMPTS = 3, OFFLOAD_RETRY_MS = 30 * MIN;
const MIN_FREE = 12 * 1024 ** 3, TICK_MS = 30e3;

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
const opts = dd >= 0 ? argv.slice(0, dd) : argv;
const arg = (k, d) => { const v = opts.findLast((a) => a.startsWith(`--${k}=`)); return v ? v.slice(k.length + 3) : d; };
const flag = (k) => opts.includes(`--${k}`);
const PASS = [...opts.filter((a) => a.startsWith('--runner-arg=')).map((a) => a.slice(13)), ...(dd >= 0 ? argv.slice(dd + 1) : [])];
const ONLY = arg('only') ? new Set(arg('only').split(',').filter(Boolean)) : null;
const SKIP = arg('skip') ? new Set(arg('skip').split(',').filter(Boolean)) : null;
const NO_OFFLOAD = flag('no-offload'), OFFLOAD_EXISTING = flag('offload-existing');
const ISOLATED_CHROME = flag('isolated-chrome'), LEGACY_LOOP = flag('legacy-loop');
const SHARED_DISP = +arg('display', 90) || 90;
const WORKERS_PER_CHROME = Math.max(1, +arg('workers-per-chrome', 4) || 4);
export function proxyForGroup(g, proxies) {
  if (!proxies || !proxies.length) return '';
  const raw = String(proxies[(g - 1) % proxies.length] || '').trim();
  return (!raw || raw === 'direct' || raw === 'none') ? '' : raw;
}

const PROXY = arg('proxy', process.env.ANYROR_PROXY || '');
const PROXIES_RAW = arg('proxies', process.env.ANYROR_PROXIES || '');
const PROXIES = PROXIES_RAW
  ? PROXIES_RAW.split(',').map((s) => s.trim()).filter(Boolean)
  : (PROXY ? [PROXY] : []);
const MULTI_IP = PROXIES.length > 1;
const proxyOf = (g) => proxyForGroup(g, PROXIES);
const proxyLabel = (g) => proxyOf(g) || 'direct';
const BASE_CHROME_ARGS = process.env.DISTRICT_CHROME_ARGS ?? DEFAULT_CHROME_ARGS;
const chromeArgsForGroup = (g) => {
  const p = proxyOf(g);
  return [BASE_CHROME_ARGS, p ? `--proxy-server=${p}` : ''].filter(Boolean).join(' ');
};
async function proxyReady(proxyUrl) {
  if (!proxyUrl) return true;
  try {
    const u = new URL(proxyUrl);
    if (!u.hostname || !u.port) return true;
    return await hasInternet({ timeoutMs: 1200, targets: [[u.hostname, +u.port]] });
  } catch {
    return true;
  }
}
const STAGGER_MS = (+arg('stagger', 30) || 0) * 1000;

const ts = () => new Date().toISOString();
const log = (m) => { mkdirSync(D, { recursive: true }); appendFileSync(LOG, `${ts()} ${m}\n`); if (process.stdout.isTTY) console.log(m); };
const writeJsonAtomic = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + '.tmp', JSON.stringify(o, null, 1)); renameSync(p + '.tmp', p); };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const cmdline = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return []; } };
const pgrep = (re) => { try { return execFileSync('pgrep', ['-f', re], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number).filter((p) => p !== process.pid); } catch { return []; } };
const nameOf = (pid) => cmdline(pid).filter((a) => a.startsWith('--name=')).map((a) => a.slice(7)).pop() || 'Bhalej';
const profileOf = (pid) => cmdline(pid).filter((a) => a.startsWith('--profile=')).map((a) => a.slice(10)).pop() || BASE_PROFILE;
const workerArgOf = (pid) => { const w = cmdline(pid).filter((a) => a.startsWith('--worker=')).map((a) => +a.slice(9)).pop(); return w || null; };
const display = (k) => ISOLATED_CHROME ? (SHARED_DISP + k) : SHARED_DISP;
const chromeGroup = (k) => Math.ceil(k / WORKERS_PER_CHROME);
const cdpPort = (g) => 9220 + g;
const cdpUrl = (g) => `http://127.0.0.1:${cdpPort(g)}`;
const profileFor = (k) => `.chrome-profile-anyror-w${k}`;
const sharedProfileFor = (g) => `.chrome-profile-anyror-shared-${g}`;
const fmtDur = (ms) => { if (ms <= 0) return '0m'; const m = Math.round(ms / MIN); return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`; };
const freeBytes = () => { try { return +execFileSync('df', ['--output=avail', '-B1', ROOT], { encoding: 'utf8' }).trim().split('\n').pop(); } catch { return Infinity; } };
const gb = (b) => `${(b / 1024 ** 3).toFixed(1)} GB`;

// ---------------------------------------------------------------------------- queue
function catalogNames() {
  const c = readJson(join(ROOT, 'data/catalog/village-codes.json'));
  const m = new Map();
  for (const v of c?.villages || []) m.set(`${v.codes.district}/${v.codes.taluka}/${v.codes.village}`, v.name);
  return m;
}
function buildPlan() {
  const known = catalogNames();
  const rows = [];
  for (const f of CASCADES) {
    const c = JSON.parse(readFileSync(join(ROOT, f), 'utf8'));
    for (const t of c.talukas) for (const v of t.villages) {
      const key = `${c.district.code}/${t.code}/${v.code}`;
      rows.push({
        name: known.get(key) || `${v.en.replace(/[^A-Za-z0-9]/g, '')}-${c.district.code}${t.code}${v.code}`,
        district: c.district.code, taluka: t.code, village: v.code,
        district_en: c.district.en, taluka_en: t.en, en: v.en, gu: v.gu,
      });
    }
  }
  rows.sort((a, b) => (a.district + a.taluka + a.village).localeCompare(b.district + b.taluka + b.village));
  const seen = new Set();
  for (const r of rows) { if (seen.has(r.name)) throw new Error(`duplicate village name ${r.name}`); seen.add(r.name); }
  return rows;
}
const stateOf = (name) => readJson(join(STATE_DIR, `${name}.json`))?.summary || null;
function loadQueue() {
  const plan = buildPlan();
  const q = readJson(QUEUE) || {
    created: ts(), target_workers: null, cooldown_until: null,
    group_cooldowns: {}, group_block_events: {}, group_targets: {}, group_halted: {},
    block_events: [], villages: [],
  };
  q.group_cooldowns ||= {};
  q.group_block_events ||= {};
  q.group_targets ||= {};
  q.group_halted ||= {};
  q.block_events ||= [];
  const by = new Map(q.villages.map((v) => [v.name, v]));
  q.villages = plan.map((p) => ({ status: 'pending', attempts: 0, ...by.get(p.name), ...p }));
  for (const v of q.villages) refreshCounts(v);
  return q;
}
function refreshCounts(v) {
  const s = stateOf(v.name);
  if (!s) return;
  v.surveys_done = (s.done || 0) + (s.skipped || 0);
  v.surveys_total = s.total;
  v.remaining = s.remaining;
  if (s.remaining === 0 && (v.status === 'pending' || v.status === 'failed')) {
    // Found finished by its state file (e.g. a village done before the district run): not offloaded
    // automatically — only with --offload-existing. Villages the orchestrator finishes get 'pending'.
    v.status = 'done'; v.finished_at ||= ts(); v.offload ||= OFFLOAD_EXISTING ? 'pending' : 'existing';
  }
  if (OFFLOAD_EXISTING && v.status === 'done' && v.offload === 'existing') v.offload = 'pending';
}
let Q = null;
const saveQueue = () => { Q.updated = ts(); writeJsonAtomic(QUEUE, Q); };

// ---------------------------------------------------------------------------- survey rate
function surveysSince(names, sinceMs) {
  let n = 0;
  for (const name of names) {
    const f = join(OUT, `village-anyror-${name}.log`);
    let st; try { st = statSync(f); } catch { continue; }
    if (st.mtimeMs < sinceMs) continue;
    const lines = readFileSync(f, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const [t, , , status] = lines[i].split('\t');
      if (!t) continue;
      const tm = Date.parse(t);
      if (!(tm >= sinceMs)) break;
      if (status === 'done') n++;
    }
  }
  return n;
}
const startedNames = () => Q.villages.filter((v) => v.started_at || v.surveys_total).map((v) => v.name);

// ---------------------------------------------------------------------------- status
function lastLine(name) {
  let best = null;
  for (const f of [join(OUT, `village-anyror-${name}.log`), join(OUT, `village-loop-${name}.log`)]) {
    try { const st = statSync(f); if (!best || st.mtimeMs > best.m) best = { m: st.mtimeMs, f }; } catch { /* none */ }
  }
  if (!best) return { age: '-', text: '' };
  const lines = readFileSync(best.f, 'utf8').trimEnd().split('\n');
  return { age: fmtDur(Date.now() - best.m), text: lines[lines.length - 1].replace(/\t/g, ' ').slice(0, 90) };
}
function status() {
  Q = loadQueue();
  const pid = +readJson(PIDF) || +(existsSync(PIDF) ? readFileSync(PIDF, 'utf8') : 0);
  const orch = alive(pid) && cmdline(pid).some((a) => a.endsWith('district-run.mjs'));
  const now = Date.now();
  console.log(`== district-run ${new Date().toLocaleString('en-GB')} ==  orchestrator: ${orch ? `running (pid ${pid})` : 'NOT running'}${existsSync(HALT) ? '   !! HALT: ' + readFileSync(HALT, 'utf8').trim() : ''}`);
  console.log(`worker target ${Q.target_workers ?? '-'}   cooldown ${Q.cooldown_until && Date.parse(Q.cooldown_until) > now ? 'remaining ' + fmtDur(Date.parse(Q.cooldown_until) - now) : 'none'}${Q.site_pause_until && Date.parse(Q.site_pause_until) > now ? '   site-pause ' + fmtDur(Date.parse(Q.site_pause_until) - now) : ''}${Q.network_offline ? '   network OFFLINE (since ' + Q.network_offline + ')' : ''}   blocks so far ${Q.block_events.length} (24 h: ${Q.block_events.filter((b) => now - Date.parse(b) < 24 * H).length})   disk free ${gb(freeBytes())}`);
  const groupKeys = Object.keys(Q.group_cooldowns || {}).concat(Object.keys(Q.group_targets || {}));
  const numGroups = Math.max(MULTI_IP ? PROXIES.length : 0, ...groupKeys.map(Number).filter(Boolean));
  if (numGroups > 1) {
    const runningByG = {};
    for (const v of Q.villages) if (v.status === 'running') { const g = chromeGroup(v.worker || 1); runningByG[g] = (runningByG[g] || 0) + 1; }
    const parts = [];
    for (let g = 1; g <= numGroups; g++) {
      const k = String(g);
      const cd = Q.group_cooldowns[k] && Date.parse(Q.group_cooldowns[k]) > now ? `cooldown ${fmtDur(Date.parse(Q.group_cooldowns[k]) - now)}` : Q.group_halted[k] ? 'HALTED' : 'active';
      const cap = Q.group_targets[k] ?? WORKERS_PER_CHROME;
      parts.push(`g${g}(${proxyLabel(g)}) ${runningByG[g] || 0}/${cap} ${cd}`);
    }
    console.log(`groups: ${parts.join('  |  ')}`);
  }
  console.log('');
  console.log('wkr disp village                   surveys        last log');
  const running = Q.villages.filter((v) => v.status === 'running').sort((a, b) => a.worker - b.worker);
  for (const v of running) {
    const l = lastLine(v.name);
    const up = alive(v.pid) ? '' : ' (loop dead?)';
    const grp = numGroups > 1 ? `:${display(v.worker)}/g${chromeGroup(v.worker)}` : `:${display(v.worker)}`;
    console.log(`w${String(v.worker).padEnd(2)} ${grp.padEnd(6)} ${v.name.padEnd(24)} ${`${v.surveys_done ?? 0}/${v.surveys_total ?? '?'}`.padEnd(14)} ${l.age.padStart(6)} ago${up}  ${l.text}`);
  }
  if (!running.length) console.log('(no worker running)');
  const off = Q.villages.find((v) => v.offload === 'running');
  if (off) console.log(`offload running: ${off.name}`);
  const c = {}; for (const v of Q.villages) c[v.status] = (c[v.status] || 0) + 1;
  const doneNotOff = Q.villages.filter((v) => v.status === 'done').length;
  const names = startedNames();
  const r1 = surveysSince(names, now - H), r6 = surveysSince(names, now - 6 * H) / 6;
  // ETA: surveys left in known villages + average village size × villages with no state yet.
  const known = Q.villages.filter((v) => v.surveys_total);
  const avg = known.length ? known.reduce((s, v) => s + v.surveys_total, 0) / known.length : 1500;
  const left = Q.villages.reduce((s, v) => s + (v.status === 'offloaded' || v.status === 'done' ? 0 : v.surveys_total ? (v.remaining ?? v.surveys_total - (v.surveys_done || 0)) : avg), 0);
  const rate = r6 || r1;
  console.log('');
  console.log(`villages ${Q.villages.length}: offloaded ${c.offloaded || 0}, done-not-offloaded ${doneNotOff}, running ${c.running || 0}, pending ${c.pending || 0}, failed ${c.failed || 0}`);
  console.log(`surveys/hour: last 1 h ${r1}, last 6 h ${r6.toFixed(0)}   surveys left ≈ ${Math.round(left).toLocaleString('en-IN')} (avg ${Math.round(avg)}/village unseen)   ETA ${rate ? `${(left / rate / 24).toFixed(1)} days at ${Math.round(rate)}/h` : 'n/a (no rate yet)'}`);
  const pendingRetry = Q.villages.filter((v) => v.status === 'pending' && v.retry_after && Date.parse(v.retry_after) > now);
  if (pendingRetry.length) console.log(`waiting to retry: ${pendingRetry.map((v) => `${v.name}(${fmtDur(Date.parse(v.retry_after) - now)})`).join(' ')}`);
  console.log('');
  console.log('orchestrator.log (last 5):');
  try { console.log(readFileSync(LOG, 'utf8').trimEnd().split('\n').slice(-5).map((l) => '  ' + l.slice(0, 160)).join('\n')); } catch { console.log('  (none)'); }
}

// ---------------------------------------------------------------------------- workers & shared pools
function ensureProfileDir(relDir) {
  const dst = join(ROOT, relDir);
  if (existsSync(dst)) return dst;
  const SKIP = /^(Singleton.*|Cache|Code Cache|GPUCache|ShaderCache|GrShaderCache|GraphiteDawnCache|GPUPersistentCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|component_crx_cache|extensions_crx_cache|Crashpad|BrowserMetrics.*|Service Worker|optimization_guide_.*|screen_ai|Cookies|Cookies-journal|Sessions|Session Storage|Current Session|Current Tabs|Last Session|Last Tabs)$/;
  cpSync(join(ROOT, BASE_PROFILE), dst, { recursive: true, filter: (src) => !SKIP.test(basename(src)) });
  // The source profile may record an unclean exit; clear it so the copy shows no "Restore pages?" bubble.
  try {
    const pf = join(dst, 'Default/Preferences');
    const pr = JSON.parse(readFileSync(pf, 'utf8'));
    pr.profile = { ...pr.profile, exit_type: 'Normal', exited_cleanly: true };
    writeFileSync(pf, JSON.stringify(pr));
  } catch { /* no Preferences yet */ }
  log(`created profile ${relDir} from ${BASE_PROFILE}`);
  return dst;
}
const xvfb = {};   // dispNum -> pid
function xvfbPidFromLock(n) {
  try { const p = +readFileSync(`/tmp/.X${n}-lock`, 'utf8').trim(); return alive(p) && /Xvfb/.test(cmdline(p)[0] || '') ? p : 0; } catch { return 0; }
}
async function ensureXvfb(n) {
  if (alive(xvfb[n])) return true;
  const existing = xvfbPidFromLock(n);
  if (existing) { xvfb[n] = existing; log(`reusing Xvfb :${n} (pid ${existing})`); return true; }
  const c = spawn('nice', ['-n', '15', 'Xvfb', `:${n}`, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'],
    { detached: true, stdio: 'ignore' });
  c.unref();
  xvfb[n] = c.pid;
  for (let i = 0; i < 20 && !existsSync(`/tmp/.X11-unix/X${n}`); i++) await sleep(250);
  if (!alive(c.pid)) { log(`Xvfb :${n} failed to start`); return false; }
  log(`started Xvfb :${n} (pid ${c.pid})`);
  return true;
}

let solverProc = null;
async function ensureSolver() {
  if (solverProc && alive(solverProc.pid) && existsSync(SOLVER_SOCK)) return true;
  if (!existsSync(PY) || !existsSync(INFER)) { log('shared solver: python/infer.py missing, workers will spawn own'); return false; }
  try { if (existsSync(SOLVER_SOCK)) unlinkSync(SOLVER_SOCK); } catch { /* ignore */ }
  const fd = openSync(join(D, 'solver.out'), 'a');
  const env = { ...process.env, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1' };
  const c = spawn('nice', ['-n', '15', PY, INFER, '--unix-sock', SOLVER_SOCK, '--threads', '1'],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', fd, fd] });
  c.unref();
  solverProc = c;
  for (let i = 0; i < 30 && !existsSync(SOLVER_SOCK); i++) await sleep(200);
  if (!alive(c.pid) || !existsSync(SOLVER_SOCK)) { log('shared solver failed to start'); solverProc = null; return false; }
  log(`shared solver started (pid ${c.pid}) at ${SOLVER_SOCK}`);
  return true;
}

const sharedChromes = {};   // group -> { pid, port, proxy }
async function cdpReady(url) {
  try {
    const r = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}
async function ensureSharedChrome(g) {
  const port = cdpPort(g), url = cdpUrl(g), wantProxy = proxyOf(g);
  if (sharedChromes[g] && sharedChromes[g].proxy === wantProxy && alive(sharedChromes[g].pid) && await cdpReady(url)) return true;
  if (await cdpReady(url)) {
    const existing = pgrep(`remote-debugging-port=${port}`)[0] || 0;
    const curProxy = existing ? (cmdline(existing).find((a) => a.startsWith('--proxy-server=')) || '').slice(15) : '';
    if (existing && curProxy === wantProxy) {
      sharedChromes[g] = { pid: existing, port, proxy: wantProxy };
      log(`chrome g${g}: reusing pid ${existing} on :${port} proxy=${proxyLabel(g)}`);
      return true;
    }
    if (existing) {
      log(`chrome g${g}: killing pid ${existing} on :${port} (proxy changed ${curProxy || 'direct'} -> ${proxyLabel(g)})`);
      try { process.kill(existing, 'SIGTERM'); } catch { /* gone */ }
      for (let i = 0; i < 12 && alive(existing); i++) await sleep(250);
    }
  }
  const prof = ensureProfileDir(sharedProfileFor(g));
  for (const lf of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { unlinkSync(join(prof, lf)); } catch { /* none */ }
  }
  const env = { ...process.env, DISPLAY: `:${SHARED_DISP}`, XDG_SESSION_TYPE: 'x11' };
  delete env.WAYLAND_DISPLAY;
  const fd = openSync(join(D, `chrome-g${g}.out`), 'a');
  const args = [
    '--window-size=1280,800', '--window-position=0,0', '--no-first-run',
    '--no-default-browser-check', '--disable-session-crashed-bubble',
    ...chromeArgsForGroup(g).split(/\s+/).filter(Boolean),
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${prof}`, 'about:blank',
  ];
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', CHROME_BIN, ...args],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', fd, fd] });
  c.unref();
  sharedChromes[g] = { pid: c.pid, port, proxy: wantProxy };
  for (let i = 0; i < 40; i++) {
    if (!alive(c.pid)) break;
    if (await cdpReady(url)) { log(`chrome g${g}: started (pid ${c.pid}) on :${SHARED_DISP} cdp=${url} proxy=${proxyLabel(g)}`); return true; }
    await sleep(250);
  }
  log(`chrome g${g}: failed to start on :${port}`);
  try { process.kill(c.pid, 'SIGTERM'); } catch { /* gone */ }
  delete sharedChromes[g];
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = new Map();   // name -> { pid, k, child|null (adopted) }

function launch(v, k, useSolverSock) {
  const disp = display(k), g = chromeGroup(k);
  const env = { ...process.env, DISPLAY: `:${disp}`, XDG_SESSION_TYPE: 'x11', ANYROR_CHROME_ARGS: chromeArgsForGroup(g) };
  delete env.WAYLAND_DISPLAY;
  if (useSolverSock) env.ANYROR_SOLVER_SOCK = SOLVER_SOCK;
  const args = [`--district=${v.district}`, `--taluka=${v.taluka}`, `--village=${v.village}`, `--name=${v.name}`, `--worker=${k}`];
  if (ISOLATED_CHROME) {
    ensureProfileDir(profileFor(k));
    args.push(`--profile=${profileFor(k)}`);
  } else {
    env.ANYROR_CDP_URL = cdpUrl(g);
  }
  if (!LEGACY_LOOP) args.push('--once');
  args.push(...PASS);
  const fd = openSync(join(D, `w${k}.out`), 'a');
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', LOOP, ...args], { cwd: ROOT, env, detached: true, stdio: ['ignore', fd, fd] });
  Object.assign(v, { status: 'running', worker: k, pid: c.pid, started_at: ts(), attempts: v.attempts || 0 });
  delete v.retry_after;
  children.set(v.name, { pid: c.pid, k, child: c });
  c.on('exit', (code, sig) => onExit(v.name, code, sig));
  log(`w${k}: START ${v.name} (${v.district}/${v.taluka}/${v.village} ${v.taluka_en}) loop pid ${c.pid} on :${disp}${ISOLATED_CHROME ? '' : ` cdp=${env.ANYROR_CDP_URL}`} proxy=${proxyLabel(g)} args ${args.join(' ')}`);
  saveQueue();
}

/** Exit code of an adopted (non-child) loop, read from the end of its log. null = killed/unknown. */
function inferExit(name) {
  let t = ''; try { t = readFileSync(join(OUT, `village-loop-${name}.log`), 'utf8').trimEnd().split('\n').slice(-3).join('\n'); } catch { return null; }
  if (/WAF block page/.test(t)) return 3;
  if (/nothing remaining/.test(t)) return 0;
  const m = /session exit (\d+)/g;
  const hits = [...t.matchAll(m)];
  if (hits.length) return +hits[hits.length - 1][1];
  return null;
}

let draining = false;
function onExit(name, code, sig) {
  const w = children.get(name); children.delete(name);
  const v = Q.villages.find((x) => x.name === name);
  if (!v) return;
  const now = Date.now();
  refreshCounts(v);
  Object.assign(v, { last_exit: sig ? sig : code, ended_at: ts() });
  delete v.pid;
  const k = w?.k ?? v.worker;
  log(`w${k}: EXIT ${name} code ${code} sig ${sig || '-'} — ${v.surveys_done ?? 0}/${v.surveys_total ?? '?'} done, remaining ${v.remaining ?? '?'}`);
  if (draining || code === null) {
    v.status = 'pending';
    if (!draining) { v.retry_after = new Date(now + RETRY_MS).toISOString(); log(`  ${name} loop was killed — back to pending, not before ${v.retry_after}`); }
  } else if (code === 0) {
    delete v.post_blocks;
    if (v.remaining === 0) { v.status = 'done'; v.finished_at = ts(); v.offload = 'pending'; }
    else {
      // Session finished cleanly with surveys left: rest this village 15–25 min and free the worker slot.
      const restMs = (15 + Math.random() * 10) * MIN;
      v.status = 'pending';
      v.retry_after = new Date(now + restMs).toISOString();
      log(`  ${name} resting ${Math.round(restMs / MIN)}m until ${v.retry_after}; worker slot w${k} freed`);
    }
  } else if (code === 3) {
    v.status = 'pending';
    onBlock(v, now);
  } else if (networkOffline && code !== 0) {
    // Dropped during a laptop/router outage: leave pending with no retry_after so it resumes immediately on reconnect.
    v.status = 'pending';
    delete v.retry_after;
    log(`  ${name} exited ${code} while network offline — queued for immediate resume when internet returns`);
  } else if (code === 4) {
    // 5 consecutive errors (site/network down): pause launches 15 min without burning village attempts.
    v.status = 'pending';
    v.retry_after = new Date(now + 15 * MIN).toISOString();
    Q.site_pause_until = new Date(now + 15 * MIN).toISOString();
    log(`  ${name} exited 4 (site/network down) — 15m global launch pause until ${Q.site_pause_until}`);
  } else if (code === 6) {
    // Single-POST WAF signature block (GET probe clean): rest ONLY this village, never penalize the IP group.
    v.status = 'pending';
    v.post_blocks = (v.post_blocks || 0) + 1;
    const waitMin = v.post_blocks >= 3 ? 360 : 60;
    v.retry_after = new Date(now + waitMin * MIN).toISOString();
    log(`  ${name} exited 6 (single-POST WAF block, GET clean) — resting ONLY ${name} for ${waitMin}m (g${chromeGroup(k)} unaffected)`);
  } else {
    v.attempts = (v.attempts || 0) + 1;
    if (v.attempts >= MAX_ATTEMPTS) { v.status = 'failed'; log(`  ${name} FAILED after ${v.attempts} attempts`); }
    else { v.status = 'pending'; v.retry_after = new Date(now + RETRY_MS).toISOString(); log(`  ${name} attempt ${v.attempts}/${MAX_ATTEMPTS} — retry after ${v.retry_after}`); }
  }
  saveQueue();
}
function onBlock(v, now) {
  const live = Q.villages.filter((x) => x.status === 'running').length;
  const fetched = surveysSince(startedNames(), now - H);
  const gNum = chromeGroup(v.worker || 1), gKey = String(gNum);
  if (MULTI_IP) {
    const sameEvent = Q.group_cooldowns[gKey] && Date.parse(Q.group_cooldowns[gKey]) > now;
    appendFileSync(BLOCKS, `${ts()}\tlive_workers=${live + 1}\tsurveys_last_hour=${fetched}\tvillage=${v.name}\tworker=w${v.worker}\tgroup=g${gNum}\tproxy=${proxyLabel(gNum)}${sameEvent ? '\tsame-event' : ''}\n`);
    if (sameEvent) { log(`  WAF block on ${v.name} (g${gNum} ${proxyLabel(gNum)}) — inside cooldown, same event`); return; }
    const iso = new Date(now).toISOString();
    Q.block_events.push(iso);
    (Q.group_block_events[gKey] ||= []).push(iso);
    Q.group_cooldowns[gKey] = new Date(now + COOLDOWN_MS).toISOString();
    const prev = Q.group_targets[gKey] ?? WORKERS_PER_CHROME;
    Q.group_targets[gKey] = Math.max(1, prev - 1);
    log(`  WAF BLOCK on ${v.name} [g${gNum} ${proxyLabel(gNum)}] (${live + 1} live, ${fetched} surveys/h) — group cooldown until ${Q.group_cooldowns[gKey]}, group target ${prev} -> ${Q.group_targets[gKey]}`);
    const recent = Q.group_block_events[gKey].filter((b) => now - Date.parse(b) < 24 * H).length;
    if (recent > 3) {
      Q.group_halted[gKey] = ts();
      log(`  GROUP HALT: g${gNum} (${proxyLabel(gNum)}) had ${recent} blocks in 24 h`);
      const numGroups = Math.max(PROXIES.length, Math.ceil((Q.target_workers || WORKERS_PER_CHROME) / WORKERS_PER_CHROME));
      const allHalted = Array.from({ length: numGroups }, (_, i) => String(i + 1)).every((k) => Q.group_halted[k]);
      if (allHalted) {
        writeFileSync(HALT, `${ts()} all ${numGroups} proxy groups halted (>3 blocks in 24 h). Delete this file (or --clear-halt) to resume.\n`);
        log('  HALT: all proxy groups halted');
      }
    }
    return;
  }
  const sameEvent = Q.cooldown_until && Date.parse(Q.cooldown_until) > now;
  appendFileSync(BLOCKS, `${ts()}\tlive_workers=${live + 1}\tsurveys_last_hour=${fetched}\tvillage=${v.name}\tworker=w${v.worker}\ttarget=${Q.target_workers}${sameEvent ? '\tsame-event' : ''}\n`);
  if (sameEvent) { log(`  WAF block on ${v.name} — inside the current cooldown, same event`); return; }
  Q.block_events.push(new Date(now).toISOString());
  Q.cooldown_until = new Date(now + COOLDOWN_MS).toISOString();
  const prev = Q.target_workers;
  Q.target_workers = Math.max(1, prev - 2);
  log(`  WAF BLOCK on ${v.name} (${live + 1} live, ${fetched} surveys in the last hour) — cooldown until ${Q.cooldown_until}, worker target ${prev} -> ${Q.target_workers}`);
  const recent = Q.block_events.filter((b) => now - Date.parse(b) < 24 * H).length;
  if (recent > 3) {
    writeFileSync(HALT, `${ts()} ${recent} WAF block events in 24 h — halted. Delete this file (or --clear-halt) to resume.\n`);
    log(`  HALT: ${recent} blocks in 24 h`);
  }
}

// ---------------------------------------------------------------------------- offload
let offloading = null;
function maybeOffload() {
  if (offloading || draining || NO_OFFLOAD) return;
  const now = Date.now();
  const v = Q.villages.find((x) => x.status === 'done' && (x.offload === 'pending' || x.offload === 'failed')
    && (!ONLY || ONLY.has(x.name)) && (!x.offload_retry_after || Date.parse(x.offload_retry_after) <= now));
  if (!v) return;
  if (!existsSync(OFFLOAD)) {
    if (!v.offload_missing_logged) { log(`offload: ${OFFLOAD} missing — ${v.name} stays done-not-offloaded`); v.offload_missing_logged = true; }
    v.offload_retry_after = new Date(now + OFFLOAD_RETRY_MS).toISOString();
    saveQueue();
    return;
  }
  delete v.offload_missing_logged;
  v.offload = 'running'; v.offload_attempts = (v.offload_attempts || 0) + 1;
  const fd = openSync(join(D, 'offload.out'), 'a');
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', OFFLOAD, v.name, v.district_en, v.taluka_en], { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] });
  offloading = { name: v.name, pid: c.pid };
  log(`offload: START ${v.name} ${v.district_en} "${v.taluka_en}" (pid ${c.pid}, attempt ${v.offload_attempts})`);
  saveQueue();
  c.on('exit', (code, sig) => {
    offloading = null;
    if (code === 0) { v.status = 'offloaded'; v.offload = 'done'; v.offloaded_at = ts(); delete v.offload_retry_after; log(`offload: DONE ${v.name}`); }
    else { v.offload = 'failed'; v.offload_retry_after = new Date(Date.now() + OFFLOAD_RETRY_MS).toISOString(); log(`offload: FAILED ${v.name} code ${code} sig ${sig || '-'} — retry after ${v.offload_retry_after}`); }
    saveQueue();
  });
}

export function pickNextVillage(villages, { only = null, skip = null, now = Date.now(), maxPartial = Infinity } = {}) {
  const eligible = villages.filter((x) => x.status === 'pending'
    && (!only || only.has(x.name))
    && (!skip || !skip.has(x.name))
    && !x.external
    && (!x.retry_after || Date.parse(x.retry_after) <= now));
  if (!eligible.length) return null;
  const started = eligible
    .filter((x) => (x.surveys_done || 0) > 0)
    .sort((a, b) => ((b.surveys_done || 0) / Math.max(1, b.surveys_total || 1))
      - ((a.surveys_done || 0) / Math.max(1, a.surveys_total || 1)));
  if (started.length) return started[0];
  const partialCount = villages.filter((x) => (x.status === 'running' || x.status === 'pending')
    && (x.surveys_done || 0) > 0 && (x.remaining === undefined || x.remaining > 0)).length;
  if (partialCount >= maxPartial) return null;
  return eligible[0];
}

export function pickNextSlot({
  targetWorkers, workersPerChrome = 4, busyWorkers = new Set(), now = Date.now(),
  groupCooldowns = {}, groupHalted = {}, groupTargets = {}, groupRunning = {}, skipGroups = new Set(),
}) {
  for (let k = 1; k <= targetWorkers; k++) {
    if (busyWorkers.has(k)) continue;
    const g = Math.ceil(k / Math.max(1, workersPerChrome));
    const gk = String(g);
    if (skipGroups.has(g) || groupHalted[gk]) continue;
    if (groupCooldowns[gk] && Date.parse(groupCooldowns[gk]) > now) continue;
    const cap = groupTargets[gk] ?? workersPerChrome;
    if ((groupRunning[gk] || 0) >= cap) continue;
    return { k, g };
  }
  return null;
}

// ---------------------------------------------------------------------------- scheduler
let lastLaunch = 0, diskLow = false, cooldownLogged = false, sitePauseLogged = false, networkOffline = false;
const groupCooldownLogged = new Set(), proxyDownLogged = new Set();
async function tick() {
  if (draining) return;
  const now = Date.now();
  // adopted loops: poll liveness
  for (const [name, w] of [...children]) if (!w.child && !alive(w.pid)) onExit(name, inferExit(name), null);
  // keep Xvfb alive under running workers
  for (const v of Q.villages) {
    const d = display(v.worker);
    if (v.status === 'running' && !alive(xvfb[d])) { log(`w${v.worker}: Xvfb :${d} gone`); await ensureXvfb(d); }
  }
  const online = await hasInternet();
  if (!online) {
    if (!networkOffline) {
      networkOffline = true;
      Q.network_offline = ts();
      saveQueue();
      log('network offline — pausing launches until internet returns (no WAF penalty, no attempts burned)');
    }
    return;
  }
  if (networkOffline) {
    networkOffline = false;
    delete Q.network_offline;
    Q.site_pause_until = null;
    sitePauseLogged = false;
    for (const v of Q.villages) {
      if (v.status === 'pending' && (v.last_exit === 4 || (v.last_exit === 1 && !v.attempts))) delete v.retry_after;
      if (v.offload === 'failed') delete v.offload_retry_after;
    }
    saveQueue();
    log('network back online — resuming launches immediately');
  }
  maybeOffload();
  if (existsSync(HALT)) return;
  if (!MULTI_IP) {
    const cd = Q.cooldown_until && Date.parse(Q.cooldown_until) > now;
    if (cd) { if (!cooldownLogged) { log(`cooldown until ${Q.cooldown_until} — no new villages`); cooldownLogged = true; } return; }
    if (cooldownLogged) { log(`cooldown over — resuming with worker target ${Q.target_workers}`); cooldownLogged = false; }
  } else {
    for (const [gk, until] of Object.entries(Q.group_cooldowns || {})) {
      if (until && Date.parse(until) > now) {
        if (!groupCooldownLogged.has(gk)) { log(`g${gk} (${proxyLabel(+gk)}) cooldown until ${until}`); groupCooldownLogged.add(gk); }
      } else if (groupCooldownLogged.has(gk)) {
        log(`g${gk} (${proxyLabel(+gk)}) cooldown over — resuming (target ${Q.group_targets[gk] ?? WORKERS_PER_CHROME})`);
        groupCooldownLogged.delete(gk);
      }
    }
  }
  const sp = Q.site_pause_until && Date.parse(Q.site_pause_until) > now;
  if (sp) { if (!sitePauseLogged) { log(`site pause until ${Q.site_pause_until} — no new villages`); sitePauseLogged = true; } return; }
  if (sitePauseLogged) { log(`site pause over — resuming`); sitePauseLogged = false; }
  const free = freeBytes();
  if (free < MIN_FREE) { if (!diskLow) log(`disk free ${gb(free)} < 12 GB — no new villages`); diskLow = true; return; }
  if (diskLow) { log(`disk free ${gb(free)} — recovered`); diskLow = false; }
  if (now - lastLaunch < STAGGER_MS) return;
  const busy = new Set(), groupRunning = {};
  for (const v of Q.villages) if (v.status === 'running') {
    busy.add(v.worker);
    const gk = String(chromeGroup(v.worker || 1));
    groupRunning[gk] = (groupRunning[gk] || 0) + 1;
  }
  let slot = null;
  if (MULTI_IP) {
    const skipGroups = new Set();
    while (true) {
      const cand = pickNextSlot({
        targetWorkers: Q.target_workers, workersPerChrome: WORKERS_PER_CHROME, busyWorkers: busy, now,
        groupCooldowns: Q.group_cooldowns, groupHalted: Q.group_halted, groupTargets: Q.group_targets,
        groupRunning, skipGroups,
      });
      if (!cand) break;
      if (await proxyReady(proxyOf(cand.g))) {
        if (proxyDownLogged.has(cand.g)) { log(`g${cand.g} proxy ${proxyLabel(cand.g)} ready again`); proxyDownLogged.delete(cand.g); }
        slot = cand;
        break;
      }
      if (!proxyDownLogged.has(cand.g)) { log(`g${cand.g} proxy ${proxyLabel(cand.g)} unreachable — holding g${cand.g} launches`); proxyDownLogged.add(cand.g); }
      skipGroups.add(cand.g);
    }
  } else if (busy.size < Q.target_workers) {
    let k = 1; while (busy.has(k)) k++;
    if (k <= Q.target_workers) slot = { k, g: chromeGroup(k) };
  }
  if (!slot) return;
  const { k, g } = slot;
  const v = pickNextVillage(Q.villages, { only: ONLY, skip: SKIP, now, maxPartial: Q.target_workers + 2 });
  if (!v) return;
  // A village whose loop is alive outside the orchestrator: skip it.
  if (pgrep('village-loop\\.sh').some((p) => nameOf(p) === v.name) || pgrep('run-village-anyror\\.mjs').some((p) => nameOf(p) === v.name)) {
    log(`${v.name}: a loop/runner outside the orchestrator is alive — skipping it this run`); v.external = true; return;
  }
  if (!(await ensureXvfb(display(k)))) return;
  const useSolver = await ensureSolver();
  if (!ISOLATED_CHROME && !(await ensureSharedChrome(g))) return;
  lastLaunch = now;
  launch(v, k, useSolver);
}

function adopt() {
  for (const p of pgrep('^bash [^ ]*village-loop\\.sh')) {
    const name = nameOf(p), prof = profileOf(p), wArg = workerArgOf(p);
    const m = prof.match(/^\.chrome-profile-anyror-w(\d+)$/);
    const v = Q.villages.find((x) => x.name === name);
    if (!v) continue;
    const k = wArg || (m ? +m[1] : null);
    if (k) {
      Object.assign(v, { status: 'running', worker: k, pid: p });
      children.set(name, { pid: p, k, child: null });
      const x = xvfbPidFromLock(display(k)); if (x) xvfb[display(k)] = x;
      log(`w${k}: adopted live loop ${name} (pid ${p})`);
    } else { v.external = true; log(`${name}: loop pid ${p} not ours (profile ${prof}) — leaving it alone`); }
  }
}

async function drain(now) {
  if (!draining) {
    draining = true;
    log(`stopping: killing ${children.size} loop(s) (bash only), waiting for runners to exit`);
    for (const [, w] of children) { try { process.kill(w.pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  if (now) for (const p of ourRunners()) { try { process.kill(p, 'SIGTERM'); log(`  SIGTERM runner ${p}`); } catch { /* gone */ } }
}
const ourRunners = () => pgrep('run-village-anyror\\.mjs').filter((p) => /^\.chrome-profile-anyror-w\d+$/.test(profileOf(p)) || workerArgOf(p) !== null);

async function main() {
  mkdirSync(D, { recursive: true });
  if (flag('status')) return status();
  if (flag('stop')) {
    const pid = existsSync(PIDF) ? +readFileSync(PIDF, 'utf8') : 0;
    if (!alive(pid)) { console.log('orchestrator not running'); return; }
    process.kill(pid, flag('now') ? 'SIGUSR2' : 'SIGTERM');
    console.log(`sent ${flag('now') ? 'stop-now' : 'stop'} to pid ${pid}`);
    return;
  }
  if (flag('dry')) {
    Q = loadQueue();
    const N = +arg('workers', Q.target_workers || 6);
    const c = {}; for (const v of Q.villages) c[v.status] = (c[v.status] || 0) + 1;
    console.log(`queue: ${Q.villages.length} villages — ${JSON.stringify(c)}${ONLY ? `  (--only ${[...ONLY].join(',')})` : ''}`);
    const byT = new Map(); for (const v of Q.villages) { const key = `${v.district_en} ${v.taluka} ${v.taluka_en}`; byT.set(key, (byT.get(key) || 0) + 1); }
    for (const [t, n] of byT) console.log(`  ${t.padEnd(32)} ${n}`);
    console.log(`already done by state file: ${Q.villages.filter((v) => v.status === 'done' || v.status === 'offloaded').map((v) => v.name).join(', ') || 'none'}`);
    console.log(`in progress (state file, remaining > 0): ${Q.villages.filter((v) => v.remaining > 0).map((v) => `${v.name} ${v.surveys_done}/${v.surveys_total}`).join(', ') || 'none'}`);
    const sim = Q.villages.map((v) => (v.status === 'running' && !alive(v.pid) ? { ...v, status: 'pending' } : { ...v }));
    const next = [];
    for (let i = 0; i < N; i++) {
      const pick = pickNextVillage(sim, { only: ONLY, skip: SKIP, now: Date.now(), maxPartial: N + 2 });
      if (!pick) break;
      pick.status = 'running';
      next.push(pick);
    }
    console.log(`\nfirst ${N} assignments (workers=${N}, stagger ${STAGGER_MS / 1000}s):`);
    next.forEach((v, i) => {
      const k = i + 1;
      const g = chromeGroup(k);
      const prof = ISOLATED_CHROME ? profileFor(k) : sharedProfileFor(g);
      console.log(`  w${k} :${display(k)} ${prof}${existsSync(join(ROOT, prof)) ? '' : ' (new copy)'}  ${v.name}  ${v.district_en}/${v.taluka_en}/${v.en}`);
      console.log(`      DISPLAY=:${display(k)} XDG_SESSION_TYPE=x11 (WAYLAND_DISPLAY unset)${ISOLATED_CHROME ? '' : ` ANYROR_CDP_URL=${cdpUrl(g)}`} ANYROR_SOLVER_SOCK=${SOLVER_SOCK}`);
      console.log(`      nice -n 15 ionice -c3 ${LOOP.replace(ROOT + '/', '')}${LEGACY_LOOP ? '' : ' --once'} --district=${v.district} --taluka=${v.taluka} --village=${v.village} --name=${v.name} --worker=${k}${ISOLATED_CHROME ? ` --profile=${prof}` : ''} ${PASS.join(' ')}`);
    });
    console.log(`\ndisk free ${gb(freeBytes())}; HALT ${existsSync(HALT) ? 'present' : 'absent'}; watchdog ${pgrep('village-watchdog\\.sh').length ? 'ALIVE (would refuse)' : 'not running'}`);
    return;
  }

  // singleton: flock on an fd this process holds (the lock lives exactly as long as node does)
  const lfd = openSync(LOCK, 'a');
  if (spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', lfd] }).status !== 0) { console.error('another district-run holds the lock — exiting'); process.exit(1); }
  if (pgrep('village-watchdog\\.sh').length) { console.error('village-watchdog.sh is alive — refusing to start (stop it: pkill -f village-watchdog.sh)'); process.exit(2); }
  if (flag('clear-halt') && existsSync(HALT)) { unlinkSync(HALT); }
  if (existsSync(HALT)) { console.error(`HALT present: ${readFileSync(HALT, 'utf8').trim()} — delete it or pass --clear-halt`); process.exit(2); }
  writeFileSync(PIDF, String(process.pid));

  Q = loadQueue();
  delete Q.network_offline;
  for (const v of Q.villages) { if (v.status === 'running') { v.status = 'pending'; delete v.pid; } delete v.external; if (v.offload === 'running') v.offload = 'failed'; }
  const cliWorkers = +arg('workers', 0);
  Q.target_workers = cliWorkers || Q.target_workers || 6;
  if (MULTI_IP) {
    if (Q.cooldown_until) {
      if (Date.parse(Q.cooldown_until) > Date.now() && !Q.group_cooldowns['1']) {
        Q.group_cooldowns['1'] = Q.cooldown_until;
        log(`migrated active global cooldown into g1 (${proxyLabel(1)}) until ${Q.cooldown_until}`);
      }
      Q.cooldown_until = null;
    }
    if (!Q.group_block_events['1']?.length && Q.block_events.length) {
      Q.group_block_events['1'] = [...Q.block_events];
    }
    const numGroups = Math.max(PROXIES.length, Math.ceil(Q.target_workers / WORKERS_PER_CHROME));
    for (let g = 1; g <= numGroups; g++) {
      const gk = String(g);
      const wantCap = Math.min(WORKERS_PER_CHROME, Math.max(1, Q.target_workers - (g - 1) * WORKERS_PER_CHROME));
      if (flag('clear-halt')) delete Q.group_halted[gk];
      if (cliWorkers || Q.group_targets[gk] === undefined) Q.group_targets[gk] = wantCap;
    }
  }
  adopt();
  saveQueue();
  log(`district-run started (pid ${process.pid}) — worker target ${Q.target_workers}${MULTI_IP ? ` (proxies: ${PROXIES.map((_, i) => `g${i + 1}=${proxyLabel(i + 1)}`).join(', ')})` : ''}${ONLY ? `, only ${[...ONLY].join(',')}` : ''}${SKIP ? `, skip ${[...SKIP].join(',')}` : ''}${PASS.length ? `, runner args ${PASS.join(' ')}` : ''}; ${Q.villages.filter((v) => v.status === 'pending').length} pending`);

  let stopReq = 0;
  const onStop = (now) => () => { stopReq++; drain(now || stopReq > 1); };
  process.on('SIGTERM', onStop(false)); process.on('SIGINT', onStop(false)); process.on('SIGHUP', () => {});
  process.on('SIGUSR2', onStop(true));

  while (true) {
    if (draining) {
      const left = ourRunners();
      if (!left.length && !offloading) break;
      await sleep(5000);
      continue;
    }
    try { await tick(); } catch (e) { log(`tick error: ${e.stack || e.message}`); }
    await sleep(TICK_MS);
  }
  for (const v of Q.villages) if (v.status === 'running') { v.status = 'pending'; delete v.pid; }
  saveQueue();
  for (const [g, ch] of Object.entries(sharedChromes)) { try { process.kill(ch.pid, 'SIGTERM'); log(`chrome g${g}: killed pid ${ch.pid}`); } catch { /* gone */ } }
  if (solverProc) { try { process.kill(solverProc.pid, 'SIGTERM'); log(`shared solver killed pid ${solverProc.pid}`); } catch { /* gone */ } }
  try { if (existsSync(SOLVER_SOCK)) unlinkSync(SOLVER_SOCK); } catch { /* gone */ }
  for (const [d, p] of Object.entries(xvfb)) { try { process.kill(p, 'SIGTERM'); log(`killed Xvfb :${d}`); } catch { /* gone */ } }
  try { unlinkSync(PIDF); } catch { /* gone */ }
  log('district-run stopped');
  process.exit(0);
}
if (isMain) main();
