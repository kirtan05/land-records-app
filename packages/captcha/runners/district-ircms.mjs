#!/usr/bin/env node
// District-wide parallel orchestrator for the iRCMS village runner (run-village-ircms.mjs):
// every village of Anand (15) and Kheda (16), N at a time, sharing one Xvfb (:95) and 1
// lightweight Chrome per worker via CDP (required because viewnewcasestatus fires JS alert()
// on non-revenue cases, causing multi-client CDP DialogManager races if multiple Playwright
// clients attach to the same Chrome), so nothing opens on the desktop.
//
//   setsid nohup node packages/captcha/runners/district-ircms.mjs --workers=4 >/dev/null 2>&1 &
//   node packages/captcha/runners/district-ircms.mjs --status      # one screen, no side effects
//   node packages/captcha/runners/district-ircms.mjs --dry         # queue plan + first assignments
//   node packages/captcha/runners/district-ircms.mjs --stop        # SIGTERM runners, exit cleanly
//
// Options: --workers=N (default 4) · --only=Name[,Name] · --max-session=N (default 400) ·
//   --stagger=SEC (default 20) · --display=N (default 95) · --workers-per-chrome=N (default 1) ·
//   --proxy=<url> · --clear-halt · --no-offload.
//
// WAF (runner exit 3): blocks.log line, 3 h global cooldown, worker target -> max(1, N-2),
//   >3 blocks in 24 h -> output/_district_ircms/HALT.
// Site/network down (exit 4): 15 min global launch pause (no attempt burned).
// Dropdown name mismatch (exit 2): village marked failed (skipped).
// Village finished -> drive-offload-ircms.sh <Name> <DISTRICT_EN> <Taluka_en> <Village_en> (keeps JSONs, archives PDFs).
// Disk: < 12 GB free on the repo filesystem -> no new villages.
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
const D = join(OUT, '_district_ircms');
const STATE_DIR = join(OUT, '_village-state');
const CAT_DIR = join(ROOT, 'data/catalog/village-surveys');
const QUEUE = join(D, 'queue.json');
const LOG = join(D, 'orchestrator.log');
const BLOCKS = join(D, 'blocks.log');
const HALT = join(D, 'HALT');
const LOCK = join(D, 'orchestrator.lock');
const PIDF = join(D, 'orchestrator.pid');
const RUNNER = join(ROOT, 'packages/captcha/runners/run-village-ircms.mjs');
const OFFLOAD = join(ROOT, 'packages/captcha/runners/drive-offload-ircms.sh');
const CASCADES = ['apps/android/app/src/main/assets/cascade/anand_15.json', 'apps/android/app/src/main/assets/cascade/16.json'];
const BASE_PROFILE = existsSync(join(ROOT, '.chrome-profile-ircms')) ? '.chrome-profile-ircms' : '.chrome-profile-anyror-auto';
const CHROME_BIN = process.env.IRCMS_CHROME_BIN || '/opt/google/chrome/chrome';
const DEFAULT_CHROME_ARGS = '--disable-gpu --disable-extensions --mute-audio --renderer-process-limit=2 --disable-background-networking --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-sync --ozone-platform=x11';

const H = 3600e3, MIN = 60e3;
const COOLDOWN_MS = 3 * H, RETRY_MS = 30 * MIN, MAX_ATTEMPTS = 3, OFFLOAD_RETRY_MS = 30 * MIN;
const MIN_FREE = 12 * 1024 ** 3;
const TICK_MS = 20e3;

const argv = process.argv.slice(2);
const dd = argv.indexOf('--');
const opts = dd >= 0 ? argv.slice(0, dd) : argv;
const arg = (k, d) => { const v = opts.findLast((a) => a.startsWith(`--${k}=`)); return v ? v.slice(k.length + 3) : d; };
const flag = (k) => opts.includes(`--${k}`);
const PASS = [...opts.filter((a) => a.startsWith('--runner-arg=')).map((a) => a.slice(13)), ...(dd >= 0 ? argv.slice(dd + 1) : [])];
const ONLY = arg('only') ? new Set(arg('only').split(',')) : null;
const NO_OFFLOAD = flag('no-offload');
const SHARED_DISP = +arg('display', 95) || 95;
const WORKERS_PER_CHROME = Math.max(1, +arg('workers-per-chrome', 1) || 1);
const MAX_SESSION = Math.max(1, +arg('max-session', 400) || 400);
const PROXY = arg('proxy', process.env.IRCMS_PROXY || '');
const CHROME_ARGS = [
  process.env.IRCMS_CHROME_ARGS ?? DEFAULT_CHROME_ARGS,
  PROXY ? `--proxy-server=${PROXY}` : '',
].filter(Boolean).join(' ');
const STAGGER_MS = (+arg('stagger', 20) || 0) * 1000;

const ts = () => new Date().toISOString();
const log = (m) => { mkdirSync(D, { recursive: true }); appendFileSync(LOG, `${ts()} ${m}\n`); if (process.stdout.isTTY) console.log(m); };
const writeJsonAtomic = (p, o) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p + '.tmp', JSON.stringify(o, null, 1)); renameSync(p + '.tmp', p); };
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const cmdline = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return []; } };
const pgrep = (re) => { try { return execFileSync('pgrep', ['-f', re], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number).filter((p) => p !== process.pid); } catch { return []; } };
const stateNameOf = (pid) => {
  const c = cmdline(pid);
  return c.filter((a) => a.startsWith('--state-name=')).map((a) => a.slice(13)).pop()
    || c.filter((a) => a.startsWith('--village=')).map((a) => a.slice(10)).pop() || '';
};
const workerArgOf = (pid) => { const w = cmdline(pid).filter((a) => a.startsWith('--worker=')).map((a) => +a.slice(9)).pop(); return w || null; };
const chromeGroup = (k) => Math.ceil(k / WORKERS_PER_CHROME);
const cdpPort = (g) => 9230 + g;
const cdpUrl = (g) => `http://127.0.0.1:${cdpPort(g)}`;
const sharedProfileFor = (g) => `.chrome-profile-ircms-shared-${g}`;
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
function refreshCounts(v) {
  const st = readJson(join(STATE_DIR, `ircms-${v.name}.json`));
  const cat = readJson(join(CAT_DIR, `ircms-${v.name}.json`));
  if (!st && !cat) return;
  const vals = Object.values(st?.surveys || {});
  const done = vals.filter((x) => x?.status === 'done').length;
  const total = cat?.count || vals.length || null;
  v.surveys_done = done;
  if (total) {
    v.surveys_total = total;
    v.remaining = Math.max(0, total - done);
    if (v.remaining === 0 && (v.status === 'pending' || v.status === 'failed')) {
      v.status = 'done';
      v.finished_at ||= ts();
    }
    if (v.status === 'done') v.offload ||= 'pending';
  }
}
function loadQueue() {
  const plan = buildPlan();
  const q = readJson(QUEUE) || { created: ts(), target_workers: null, cooldown_until: null, site_pause_until: null, block_events: [], villages: [] };
  const by = new Map(q.villages.map((v) => [v.name, v]));
  q.villages = plan.map((p) => ({ status: 'pending', attempts: 0, ...by.get(p.name), ...p }));
  for (const v of q.villages) refreshCounts(v);
  return q;
}
let Q = null;
const saveQueue = () => { Q.updated = ts(); writeJsonAtomic(QUEUE, Q); };

function surveysSince(names, sinceMs) {
  let n = 0;
  for (const name of names) {
    const f = join(OUT, `village-ircms-${name}.log`);
    let st; try { st = statSync(f); } catch { continue; }
    if (st.mtimeMs < sinceMs) continue;
    const lines = readFileSync(f, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^(\S+)\s+\[\d+\/\d+\]\s+\S+\s+(no cases|\d+ cases)/);
      if (!m) continue;
      const tm = Date.parse(m[1]);
      if (!(tm >= sinceMs)) break;
      n++;
    }
  }
  return n;
}
const startedNames = () => Q.villages.filter((v) => v.started_at || v.surveys_total || v.surveys_done).map((v) => v.name);

function lastLine(name) {
  const f = join(OUT, `village-ircms-${name}.log`);
  try {
    const st = statSync(f);
    const lines = readFileSync(f, 'utf8').trimEnd().split('\n');
    return { age: fmtDur(Date.now() - st.mtimeMs), text: lines[lines.length - 1].replace(/\s+/g, ' ').slice(0, 90) };
  } catch { return { age: '-', text: '' }; }
}

function status() {
  Q = loadQueue();
  const pid = +readJson(PIDF) || +(existsSync(PIDF) ? readFileSync(PIDF, 'utf8') : 0);
  const orch = alive(pid) && cmdline(pid).some((a) => a.endsWith('district-ircms.mjs'));
  const now = Date.now();
  console.log(`== district-ircms ${new Date().toLocaleString('en-GB')} ==  orchestrator: ${orch ? `running (pid ${pid})` : 'NOT running'}${existsSync(HALT) ? '   !! HALT: ' + readFileSync(HALT, 'utf8').trim() : ''}`);
  console.log(`worker target ${Q.target_workers ?? '-'}   cooldown ${Q.cooldown_until && Date.parse(Q.cooldown_until) > now ? 'remaining ' + fmtDur(Date.parse(Q.cooldown_until) - now) : 'none'}${Q.site_pause_until && Date.parse(Q.site_pause_until) > now ? '   site-pause ' + fmtDur(Date.parse(Q.site_pause_until) - now) : ''}${Q.network_offline ? '   network OFFLINE (since ' + Q.network_offline + ')' : ''}   blocks so far ${Q.block_events.length} (24 h: ${Q.block_events.filter((b) => now - Date.parse(b) < 24 * H).length})   disk free ${gb(freeBytes())}`);
  console.log('');
  console.log('wkr disp village                   surveys        last log');
  const running = Q.villages.filter((v) => v.status === 'running').sort((a, b) => a.worker - b.worker);
  for (const v of running) {
    const l = lastLine(v.name);
    const up = alive(v.pid) ? '' : ' (runner dead?)';
    console.log(`w${String(v.worker).padEnd(2)} :${SHARED_DISP}  ${v.name.padEnd(24)} ${`${v.surveys_done ?? 0}/${v.surveys_total ?? '?'}`.padEnd(14)} ${l.age.padStart(6)} ago${up}  ${l.text}`);
  }
  if (!running.length) console.log('(no worker running)');
  const off = Q.villages.find((v) => v.offload === 'running');
  if (off) console.log(`offload running: ${off.name}`);
  const c = {}; for (const v of Q.villages) c[v.status] = (c[v.status] || 0) + 1;
  const doneNotOff = Q.villages.filter((v) => v.status === 'done').length;
  const names = startedNames();
  const r1 = surveysSince(names, now - H), r6 = surveysSince(names, now - 6 * H) / 6;
  const known = Q.villages.filter((v) => v.surveys_total);
  const avg = known.length ? known.reduce((s, v) => s + v.surveys_total, 0) / known.length : 1500;
  const left = Q.villages.reduce((s, v) => s + (v.status === 'offloaded' || v.status === 'done' ? 0 : v.surveys_total ? (v.remaining ?? v.surveys_total - (v.surveys_done || 0)) : avg), 0);
  const rate = r6 || r1;
  console.log('');
  console.log(`villages ${Q.villages.length}: offloaded ${c.offloaded || 0}, done-not-offloaded ${doneNotOff}, running ${c.running || 0}, pending ${c.pending || 0}, failed ${c.failed || 0}`);
  console.log(`surveys/hour: last 1 h ${r1}, last 6 h ${r6.toFixed(0)}   surveys left ≈ ${Math.round(left).toLocaleString('en-IN')}   ETA ${rate ? `${(left / rate / 24).toFixed(1)} days at ${Math.round(rate)}/h` : 'n/a (no rate yet)'}`);
  console.log('');
  console.log('orchestrator.log (last 5):');
  try { console.log(readFileSync(LOG, 'utf8').trimEnd().split('\n').slice(-5).map((l) => '  ' + l.slice(0, 160)).join('\n')); } catch { console.log('  (none)'); }
}

// ---------------------------------------------------------------------------- pools
function ensureProfileDir(relDir) {
  const dst = join(ROOT, relDir);
  if (existsSync(dst)) return dst;
  const SKIP = /^(Singleton.*|Cache|Code Cache|GPUCache|ShaderCache|GrShaderCache|GraphiteDawnCache|GPUPersistentCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|component_crx_cache|extensions_crx_cache|Crashpad|BrowserMetrics.*|Service Worker|optimization_guide_.*|screen_ai|Cookies|Cookies-journal|Sessions|Session Storage|Current Session|Current Tabs|Last Session|Last Tabs)$/;
  if (existsSync(join(ROOT, BASE_PROFILE))) {
    cpSync(join(ROOT, BASE_PROFILE), dst, { recursive: true, filter: (src) => !SKIP.test(basename(src)) });
    try {
      const pf = join(dst, 'Default/Preferences');
      const pr = JSON.parse(readFileSync(pf, 'utf8'));
      pr.profile = { ...pr.profile, exit_type: 'Normal', exited_cleanly: true };
      writeFileSync(pf, JSON.stringify(pr));
    } catch { /* no Preferences yet */ }
  } else {
    mkdirSync(dst, { recursive: true });
  }
  log(`created profile ${relDir} from ${BASE_PROFILE}`);
  return dst;
}
let xvfbPid = 0;
function xvfbPidFromLock(n) {
  try { const p = +readFileSync(`/tmp/.X${n}-lock`, 'utf8').trim(); return alive(p) && /Xvfb/.test(cmdline(p)[0] || '') ? p : 0; } catch { return 0; }
}
async function ensureXvfb(n) {
  if (alive(xvfbPid)) return true;
  const existing = xvfbPidFromLock(n);
  if (existing) { xvfbPid = existing; log(`reusing Xvfb :${n} (pid ${existing})`); return true; }
  const c = spawn('nice', ['-n', '15', 'Xvfb', `:${n}`, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'],
    { detached: true, stdio: 'ignore' });
  c.unref();
  xvfbPid = c.pid;
  for (let i = 0; i < 20 && !existsSync(`/tmp/.X11-unix/X${n}`); i++) await sleep(250);
  if (!alive(c.pid)) { log(`Xvfb :${n} failed to start`); return false; }
  log(`started Xvfb :${n} (pid ${c.pid})`);
  return true;
}
const sharedChromes = {};
async function cdpReady(url) {
  try { const r = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(1500) }); return r.ok; }
  catch { return false; }
}
async function ensureSharedChrome(g) {
  const port = cdpPort(g), url = cdpUrl(g);
  if (sharedChromes[g] && alive(sharedChromes[g].pid) && await cdpReady(url)) return true;
  if (await cdpReady(url)) {
    const existing = pgrep(`remote-debugging-port=${port}`)[0] || 0;
    if (existing) { sharedChromes[g] = { pid: existing, port }; log(`chrome g${g}: reusing pid ${existing} on :${port}`); return true; }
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
    ...CHROME_ARGS.split(/\s+/).filter(Boolean),
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${prof}`, 'about:blank',
  ];
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', CHROME_BIN, ...args],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', fd, fd] });
  c.unref();
  sharedChromes[g] = { pid: c.pid, port };
  for (let i = 0; i < 40; i++) {
    if (!alive(c.pid)) break;
    if (await cdpReady(url)) { log(`chrome g${g}: started (pid ${c.pid}) on :${SHARED_DISP} cdp=${url}`); return true; }
    await sleep(250);
  }
  log(`chrome g${g}: failed to start on :${port}`);
  try { process.kill(c.pid, 'SIGTERM'); } catch { /* gone */ }
  delete sharedChromes[g];
  return false;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = new Map();

function launch(v, k) {
  const g = chromeGroup(k);
  const env = { ...process.env, DISPLAY: `:${SHARED_DISP}`, XDG_SESSION_TYPE: 'x11', IRCMS_CDP_URL: cdpUrl(g) };
  delete env.WAYLAND_DISPLAY;
  const args = [
    RUNNER,
    `--district=${v.district_en}`, `--taluka=${v.taluka_en}`, `--village=${v.en}`,
    `--state-name=${v.name}`, `--max=${MAX_SESSION}`, `--worker=${k}`, ...PASS,
  ];
  const fd = openSync(join(D, `w${k}.out`), 'a');
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', process.execPath, ...args],
    { cwd: ROOT, env, detached: true, stdio: ['ignore', fd, fd] });
  const prevDone = v.surveys_done || 0;
  Object.assign(v, { status: 'running', worker: k, pid: c.pid, started_at: ts(), prev_done: prevDone, attempts: v.attempts || 0 });
  delete v.retry_after;
  children.set(v.name, { pid: c.pid, k, child: c });
  c.on('exit', (code, sig) => onExit(v.name, code, sig));
  log(`w${k}: START ${v.name} (${v.district_en}/${v.taluka_en}/${v.en}) pid ${c.pid} on :${SHARED_DISP} cdp=${cdpUrl(g)}`);
  saveQueue();
}

function onExit(name, code, sig) {
  const w = children.get(name); children.delete(name);
  const v = Q.villages.find((x) => x.name === name);
  if (!v) return;
  const now = Date.now();
  const prevDone = v.prev_done ?? v.surveys_done ?? 0;
  refreshCounts(v);
  Object.assign(v, { last_exit: sig ? sig : code, ended_at: ts() });
  delete v.pid;
  const k = w?.k ?? v.worker;
  log(`w${k}: EXIT ${name} code ${code} sig ${sig || '-'} — ${v.surveys_done ?? 0}/${v.surveys_total ?? '?'} done, remaining ${v.remaining ?? '?'}`);
  if (draining || code === null) {
    v.status = 'pending';
    if (!draining) { v.retry_after = new Date(now + RETRY_MS).toISOString(); }
  } else if (code === 0) {
    const madeProgress = (v.surveys_done || 0) > prevDone;
    if (v.remaining === 0) {
      v.status = 'done'; v.finished_at = ts(); v.offload ||= 'pending';
    } else if (!madeProgress && v.remaining <= 10 && (v.no_progress_runs = (v.no_progress_runs || 0) + 1) >= 2) {
      v.status = 'done'; v.finished_at = ts(); v.offload ||= 'pending'; v.errors_left = v.remaining;
      log(`  ${name} has only ${v.remaining} unresolvable survey(s) left after retries — marking done`);
    } else {
      if (madeProgress) v.no_progress_runs = 0;
      const restMs = (10 + Math.random() * 5) * MIN;
      v.status = 'pending';
      v.retry_after = new Date(now + restMs).toISOString();
      log(`  ${name} resting ${Math.round(restMs / MIN)}m until ${v.retry_after}; worker slot w${k} freed`);
    }
  } else if (code === 2) {
    v.status = 'failed';
    v.why = 'dropdown name not found on iRCMS';
    log(`  ${name} FAILED (exit 2 — dropdown mismatch, skipping)`);
  } else if (code === 3) {
    v.status = 'pending';
    onBlock(v, now);
  } else if (networkOffline && code !== 0 && code !== 2) {
    v.status = 'pending';
    delete v.retry_after;
    log(`  ${name} exited ${code} while network offline — queued for immediate resume when internet returns`);
  } else if (code === 4) {
    v.status = 'pending';
    v.retry_after = new Date(now + 15 * MIN).toISOString();
    Q.site_pause_until = new Date(now + 15 * MIN).toISOString();
    log(`  ${name} exited 4 (site/network down) — 15m global launch pause until ${Q.site_pause_until}`);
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
  const sameEvent = Q.cooldown_until && Date.parse(Q.cooldown_until) > now;
  appendFileSync(BLOCKS, `${ts()}\tlive_workers=${live + 1}\tsurveys_last_hour=${fetched}\tvillage=${v.name}\tworker=w${v.worker}\ttarget=${Q.target_workers}${sameEvent ? '\tsame-event' : ''}\n`);
  if (sameEvent) { log(`  WAF block on ${v.name} — inside current cooldown`); return; }
  Q.block_events.push(new Date(now).toISOString());
  Q.cooldown_until = new Date(now + COOLDOWN_MS).toISOString();
  const prev = Q.target_workers;
  Q.target_workers = Math.max(1, prev - 2);
  log(`  WAF BLOCK on ${v.name} (${live + 1} live, ${fetched} surveys in last hour) — cooldown until ${Q.cooldown_until}, worker target ${prev} -> ${Q.target_workers}`);
  const recent = Q.block_events.filter((b) => now - Date.parse(b) < 24 * H).length;
  if (recent > 3) {
    writeFileSync(HALT, `${ts()} ${recent} WAF block events in 24 h — halted. Delete this file (or --clear-halt) to resume.\n`);
    log(`  HALT: ${recent} blocks in 24 h`);
  }
}

export function pickNextIrcmsVillage(villages, { only = null, now = Date.now(), maxPartial = Infinity } = {}) {
  const eligible = villages.filter((x) => x.status === 'pending'
    && (!only || only.has(x.name))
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
  const c = spawn('nice', ['-n', '15', 'ionice', '-c3', OFFLOAD, v.name, v.district_en, v.taluka_en, v.en],
    { cwd: ROOT, detached: true, stdio: ['ignore', fd, fd] });
  offloading = { name: v.name, pid: c.pid };
  log(`offload: START ${v.name} (${v.district_en}/${v.taluka_en}/${v.en}) pid ${c.pid}, attempt ${v.offload_attempts}`);
  saveQueue();
  c.on('exit', (code, sig) => {
    offloading = null;
    if (code === 0) { v.status = 'offloaded'; v.offload = 'done'; v.offloaded_at = ts(); delete v.offload_retry_after; log(`offload: DONE ${v.name}`); }
    else { v.offload = 'failed'; v.offload_retry_after = new Date(Date.now() + OFFLOAD_RETRY_MS).toISOString(); log(`offload: FAILED ${v.name} code ${code} sig ${sig || '-'} — retry after ${v.offload_retry_after}`); }
    saveQueue();
  });
}

let lastLaunch = 0, diskLow = false, cooldownLogged = false, sitePauseLogged = false, networkOffline = false;
async function tick() {
  if (draining) return;
  const now = Date.now();
  for (const [name, w] of [...children]) if (!w.child && !alive(w.pid)) onExit(name, null, null);
  if (Q.villages.some((v) => v.status === 'running') && !alive(xvfbPid)) { log(`Xvfb :${SHARED_DISP} gone`); await ensureXvfb(SHARED_DISP); }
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
  const cd = Q.cooldown_until && Date.parse(Q.cooldown_until) > now;
  if (cd) { if (!cooldownLogged) { log(`cooldown until ${Q.cooldown_until} — no new villages`); cooldownLogged = true; } return; }
  if (cooldownLogged) { log(`cooldown over — resuming with worker target ${Q.target_workers}`); cooldownLogged = false; }
  const sp = Q.site_pause_until && Date.parse(Q.site_pause_until) > now;
  if (sp) { if (!sitePauseLogged) { log(`site pause until ${Q.site_pause_until} — no new villages`); sitePauseLogged = true; } return; }
  if (sitePauseLogged) { log('site pause over — resuming'); sitePauseLogged = false; }
  const free = freeBytes();
  if (free < MIN_FREE) { if (!diskLow) log(`disk free ${gb(free)} < 12 GB — no new villages`); diskLow = true; return; }
  if (diskLow) { log(`disk free ${gb(free)} — recovered`); diskLow = false; }
  if (now - lastLaunch < STAGGER_MS) return;
  const busy = new Set(Q.villages.filter((v) => v.status === 'running').map((v) => v.worker));
  if (busy.size >= Q.target_workers) return;
  let k = 1; while (busy.has(k)) k++;
  if (k > Q.target_workers) return;
  const v = pickNextIrcmsVillage(Q.villages, { only: ONLY, now, maxPartial: Q.target_workers + 2 });
  if (!v) return;
  if (pgrep('run-village-ircms\\.mjs').some((p) => stateNameOf(p) === v.name)) {
    log(`${v.name}: an external ircms runner is alive — skipping`); v.external = true; return;
  }
  if (!(await ensureXvfb(SHARED_DISP))) return;
  if (!(await ensureSharedChrome(chromeGroup(k)))) return;
  lastLaunch = now;
  launch(v, k);
}

let draining = false;
const ourRunners = () => pgrep('run-village-ircms\\.mjs').filter((p) => workerArgOf(p) !== null);
function drain() {
  if (!draining) {
    draining = true;
    log(`stopping: sending SIGTERM to ${ourRunners().length} ircms runner(s)`);
    for (const p of ourRunners()) { try { process.kill(p, 'SIGTERM'); } catch { /* gone */ } }
  }
}

async function main() {
  mkdirSync(D, { recursive: true });
  if (flag('status')) return status();
  if (flag('stop')) {
    const pid = existsSync(PIDF) ? +readFileSync(PIDF, 'utf8') : 0;
    if (!alive(pid)) { console.log('orchestrator not running'); return; }
    process.kill(pid, 'SIGTERM');
    console.log(`sent stop to pid ${pid}`);
    return;
  }
  if (flag('dry')) {
    Q = loadQueue();
    const N = +arg('workers', Q.target_workers || 4);
    const c = {}; for (const v of Q.villages) c[v.status] = (c[v.status] || 0) + 1;
    console.log(`queue: ${Q.villages.length} villages — ${JSON.stringify(c)}${ONLY ? `  (--only ${[...ONLY].join(',')})` : ''}`);
    console.log(`already done by state file: ${Q.villages.filter((v) => v.status === 'done').map((v) => v.name).join(', ') || 'none'}`);
    console.log(`in progress: ${Q.villages.filter((v) => v.remaining > 0 && v.surveys_done > 0).map((v) => `${v.name} ${v.surveys_done}/${v.surveys_total}`).join(', ') || 'none'}`);
    const sim = Q.villages.map((v) => (v.status === 'running' && !alive(v.pid) ? { ...v, status: 'pending' } : { ...v }));
    const next = [];
    for (let i = 0; i < N; i++) {
      const pick = pickNextIrcmsVillage(sim, { only: ONLY, now: Date.now(), maxPartial: N + 2 });
      if (!pick) break;
      pick.status = 'running';
      next.push(pick);
    }
    console.log(`\nfirst ${N} assignments (workers=${N}, stagger ${STAGGER_MS / 1000}s):`);
    next.forEach((v, i) => {
      const k = i + 1, g = chromeGroup(k);
      console.log(`  w${k} :${SHARED_DISP} ${sharedProfileFor(g)}  ${v.name}  ${v.district_en}/${v.taluka_en}/${v.en}`);
      console.log(`      IRCMS_CDP_URL=${cdpUrl(g)} node packages/captcha/runners/run-village-ircms.mjs --district=${v.district_en} --taluka=${v.taluka_en} --village=${v.en} --state-name=${v.name} --max=${MAX_SESSION} --worker=${k}`);
    });
    return;
  }

  const lfd = openSync(LOCK, 'a');
  if (spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', lfd] }).status !== 0) { console.error('another district-ircms holds the lock — exiting'); process.exit(1); }
  if (pgrep('village-watchdog\\.sh').length) { console.error('village-watchdog.sh is alive — refusing to start'); process.exit(2); }
  if (flag('clear-halt') && existsSync(HALT)) unlinkSync(HALT);
  if (existsSync(HALT)) { console.error(`HALT present: ${readFileSync(HALT, 'utf8').trim()}`); process.exit(2); }
  writeFileSync(PIDF, String(process.pid));

  Q = loadQueue();
  delete Q.network_offline;
  for (const v of Q.villages) { if (v.status === 'running') { v.status = 'pending'; delete v.pid; } delete v.external; if (v.offload === 'running') v.offload = 'failed'; }
  Q.target_workers = +arg('workers', 0) || Q.target_workers || 4;
  saveQueue();
  log(`district-ircms started (pid ${process.pid}) — worker target ${Q.target_workers}; ${Q.villages.filter((v) => v.status === 'pending').length} pending`);

  process.on('SIGTERM', drain); process.on('SIGINT', drain); process.on('SIGHUP', () => {});
  while (true) {
    if (draining) { if (!ourRunners().length && !offloading) break; await sleep(2000); continue; }
    try { await tick(); } catch (e) { log(`tick error: ${e.stack || e.message}`); }
    await sleep(TICK_MS);
  }
  for (const v of Q.villages) if (v.status === 'running') { v.status = 'pending'; delete v.pid; }
  saveQueue();
  for (const [g, ch] of Object.entries(sharedChromes)) { try { process.kill(ch.pid, 'SIGTERM'); } catch { /* gone */ } }
  if (xvfbPid) { try { process.kill(xvfbPid, 'SIGTERM'); } catch { /* gone */ } }
  try { unlinkSync(PIDF); } catch { /* gone */ }
  log('district-ircms stopped');
  process.exit(0);
}
if (isMain) main();
