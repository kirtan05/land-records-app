// AnyRoR "Integrated Survey Details" (record type 8) for EVERY survey number in one village,
// resumable over many sessions. Integrated record only: no entry scans, no record type 6, no deeds
// fetch. Per survey it writes the same trio run-bhalej-full.mjs writes:
//
//   output/<Name>_<TOKEN>/anyror_<Name>_<TOKEN>.html          the detail page as served
//   output/<Name>_<TOKEN>/anyror_<Name>_<TOKEN>.json          label fields, grids, owners/khata, from the pristine DOM
//   output/<Name>_<TOKEN>/AnyRoR_<Name>_<TOKEN>_Integrated.pdf applyCleanFormat → page.pdf
//
//   node packages/captcha/runners/run-village-anyror.mjs                      # Bhalej, up to 300 surveys
//   node packages/captcha/runners/run-village-anyror.mjs --max=3 --dry        # cascade + solve, never submit
//   node packages/captcha/runners/run-village-anyror.mjs --district=15 --taluka=03 --village=029 --name=Bharoda
//   node packages/captcha/runners/run-village-anyror.mjs --from=500           # start at catalogue position 500
//   node packages/captcha/runners/run-village-anyror.mjs --status             # print the state summary, no browser
//
// Testing beside a live run: --name=<X> picks the state file, log and output dirs; --catalog=<Name>
// reads another village's cached catalogue; --profile=<dir> uses another Chrome profile. E.g.
//   --name=BhalejTest --catalog=Bhalej --profile=.chrome-profile-anyror-test --max=3 --dry
//
// Target list: the village's full survey dropdown, read from the live cascade ONCE and cached at
// data/catalog/village-surveys/<Name>.json — option value and option text VERBATIM ("226/p૧ ~~ ",
// trailing space and all). Identity is surveyToken() from packages/core/identity.mjs; nothing is
// ever stripped out of a survey string.
//
// Resume: output/_village-state/<Name>.json holds pending/done/failed/skipped per survey token. A
// survey whose trio is already in output/, or whose INTEGRATED record (with its bytes) is already
// in land.db, is skipped. One line per survey goes to output/village-anyror-<Name>.log.
//
// Pacing: headed persistent Chrome on .chrome-profile-anyror-auto, one session, one tab. The
// record type → district → taluka → village cascade (four full-page POST postbacks) runs ONCE per
// session. After a survey's detail page is saved, the runner goes Back to the form: the form page
// is Cache-Control: no-store, so Chrome shows ERR_CACHE_MISS and a reload re-POSTs the postback
// that rendered it (Playwright starts Chrome with --disable-prompt-on-repost). That one request
// returns the form with all three places still selected and a NEW captcha baked in. Per survey that
// is: one form re-POST, one captcha solve, one submit. A fresh goto + full cascade happens only
// when that recovery does not give a usable form (an error, a page not on the form, a survey
// missing from the dropdown). Every wait is for the actual condition (navigation committed, DOM
// loaded, dropdown populated, captcha present) plus a 300–600 ms human floor; 4–7 s jitter between
// surveys. At most MAX_CAPTCHA_TRIES solves per survey (one per page state, the captcha read from
// the DOM and never re-fetched), and the whole session ABORTS with exit code 3 on the first WAF
// block page. There is no retry-on-block anywhere — packages/captcha/runners/village-loop.sh stops
// for good on exit 3.
//
// Exit codes: 0 session finished (or nothing pending) · 3 WAF block · 4 too many consecutive
// errors (network/site down — the loop tries again after its long pause) · 6 repeated single-POST
// WAF signature blocks (GET clean — rest village only) · 1 crash.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCleanFormat, PDF_OPTS } from '../../anyror/format.mjs';
import { surveyToken, placeId } from '../../core/identity.mjs';
import { REPO } from '../../core/repo-root.mjs';
import { classifyNetError, isHardDrop, hasInternet } from './net-check.mjs';

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const ROOT = REPO;
const OUT = join(ROOT, 'output');
const ANYROR_URL = process.env.ANYROR_URL || 'https://anyror.gujarat.gov.in/LandRecordRural.aspx/1000';   // env: a local mimic, for tests only
const LAND = '8';                                        // Integrated Survey Details
const MAX_CAPTCHA_TRIES = 3;                             // run-anyror-auto.mjs's limit, per survey
const MAX_SURVEY_SESSIONS = 3;                           // a survey that failed 3 sessions is left for a human
const MAX_CONSECUTIVE_ERRORS = 5;                        // then the site/network is down: end the session (exit 4)

const arg = (k, d) => { const v = process.argv.find((a) => a.startsWith(`--${k}=`)); return v ? v.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const DRY = flag('dry');
const DIST = arg('district', '15'), TAL = arg('taluka', '03'), VIL = arg('village', '027');
const NAME = arg('name', 'Bhalej');
const MAX = Math.max(0, +arg('max', 300) || 0);
const FROM = Math.max(0, +arg('from', 0) || 0);
const CDP_URL = arg('cdp', process.env.ANYROR_CDP_URL || '');
const LANES = Math.max(1, +arg('lanes', 1) || 1);
const MODE = (() => {
  const m = arg('mode', process.env.ANYROR_MODE || 'fetch');
  if (m !== 'fetch' && m !== 'nav') throw new Error(`invalid --mode=${m} (expected fetch or nav)`);
  return m;
})();
const [JITTER_MIN, JITTER_MAX] = (() => {
  const m = String(arg('jitter', process.env.ANYROR_JITTER || '2000-4000')).match(/^(\d+)-(\d+)$/);
  return m ? [+m[1], Math.max(+m[1], +m[2])] : [2000, 4000];
})();
// English place names for the PDF header. Defaults only for Anand/Umreth; elsewhere the Gujarati
// names read off the cascade are used unless --district-name/--taluka-name are given.
const KNOWN = { '15': 'Anand', '15/03': 'Umreth' };

const PID = placeId(DIST, TAL, VIL);                      // gj:15:03:027
const CATALOG = join(ROOT, 'data/catalog/village-surveys', `${arg('catalog', NAME)}.json`);
const STATE_DIR = join(OUT, '_village-state');
const STATE = join(STATE_DIR, `${NAME}.json`);
const SURVEY_LOG = join(OUT, `village-anyror-${NAME}.log`);
const DB_PATH = process.env.LAND_DB || join(ROOT, 'land.db');
const BLOBS = join(ROOT, 'blobs');

const ANSWER_DIALOG = /નોંધ|રેકર્ડ|મળેલ નથી|મામલતદાર|હકપત્રક|કમ્પ્યૂટરાઇઝડ/;   // from land.mjs: a land-record ANSWER, not a bad captcha
const DETAIL_RE = /InfoSurveyNoDetail/i;
const FORM_RE = /LandRecordRural\.aspx/i;

const log = (...a) => console.log(...a);
const ts = () => new Date().toISOString();
const dirToken = (tok) => `${NAME}_${tok}`;

// ---------------------------------------------------------------------------- state
const writeJsonAtomic = (p, obj) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p + '.tmp', JSON.stringify(obj, null, 1));
  renameSync(p + '.tmp', p);
};
const retryable = (s) => s.status === 'failed' && !s.permanent && (s.sessions || 0) < MAX_SURVEY_SESSIONS;
function summarize(st) {
  const c = { total: 0, done: 0, skipped: 0, failed: 0, pending: 0, failed_retryable: 0 };
  for (const s of Object.values(st.surveys)) {
    c.total++; c[s.status] = (c[s.status] || 0) + 1;
    if (retryable(s)) c.failed_retryable++;
  }
  // `remaining` is what village-loop.sh reads: 0 means the village is finished.
  c.remaining = c.pending + c.failed_retryable;
  return c;
}
function saveState(st) { st.updated_at = ts(); st.summary = summarize(st); writeJsonAtomic(STATE, st); }
function surveyLog(s, status, elapsedMs, note = '') {
  mkdirSync(OUT, { recursive: true });
  appendFileSync(SURVEY_LOG, [ts(), JSON.stringify(s.raw), s.token, status, `${(elapsedMs / 1000).toFixed(1)}s`, note].join('\t') + '\n');
}

if (isMain && flag('status')) {
  if (!existsSync(STATE)) { log(`no state yet: ${STATE}`); process.exit(0); }
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  log(JSON.stringify(summarize(st)));
  process.exit(0);
}

// ---------------------------------------------------------------------------- solver + browser (lazy)
let py = null, solverSock = null, solveFn = null;
const SOLVER_SOCK = arg('solver-sock', process.env.ANYROR_SOLVER_SOCK || '');
function startSolver() {
  if (solveFn) return solveFn;
  const parseSolve = (l) => {
    const [text, conf] = String(l).split('\t');
    if (text === 'ERR') throw new Error(`captcha solver: ${conf}`);
    return { text, conf: +conf };
  };
  if (SOLVER_SOCK) {
    let conn = null, buf = '', pending = [];
    const settleNext = (line) => {
      const entry = pending.shift();
      if (entry && !entry.done) { entry.done = true; entry.res(line); }
    };
    const failAll = (msg) => { while (pending.length) settleNext(`ERR\t${msg}`); };
    const ensureConn = () => {
      if (conn && !conn.destroyed) return Promise.resolve(conn);
      return new Promise((resolve, reject) => {
        const s = createConnection(SOLVER_SOCK);
        solverSock = s;
        buf = '';
        s.once('connect', () => { conn = s; resolve(s); });
        s.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
            const line = buf.slice(0, nl).trimEnd();
            buf = buf.slice(nl + 1);
            settleNext(line);
          }
        });
        s.on('error', (e) => {
          if (conn !== s) reject(e);
          failAll(e.message);
        });
        s.on('close', () => {
          if (conn === s) conn = null;
          if (solverSock === s) solverSock = null;
          failAll('solver socket closed');
        });
      });
    };
    solveFn = (b64) => new Promise((res) => {
      const entry = { done: false, res };
      const timer = setTimeout(() => {
        if (!entry.done) { entry.done = true; res('ERR\ttimeout'); }
      }, 25000);
      ensureConn().then((s) => {
        if (entry.done) return;
        pending.push({
          done: false,
          res: (line) => { clearTimeout(timer); if (!entry.done) { entry.done = true; res(line); } },
        });
        s.write(`b64:${b64}\n`);
      }).catch((e) => {
        clearTimeout(timer);
        if (!entry.done) { entry.done = true; res(`ERR\t${e.message}`); }
      });
    }).then(parseSolve);
    return solveFn;
  }
  const PY = join(ROOT, 'packages/captcha/.venv/bin/python');
  const INFER = join(ROOT, 'packages/captcha/pipeline/infer.py');
  const MODEL = join(ROOT, 'packages/captcha/model/anyror_cnn_real.onnx');
  for (const p of [PY, INFER, MODEL]) if (!existsSync(p)) { console.error(`missing: ${p} — see packages/captcha/README.md`); process.exit(1); }
  py = spawn(PY, [INFER, '--serve', '--threads', '1'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1' },
  });
  const pending = [];
  const settleNext = (line) => {
    const entry = pending.shift();
    if (entry && !entry.done) { entry.done = true; entry.res(line); }
  };
  createInterface({ input: py.stdout }).on('line', settleNext);
  py.on('exit', (c) => { while (pending.length) settleNext(`ERR\tsolver exited ${c}`); });
  solveFn = (b64) => new Promise((res) => {
    const entry = { done: false, res };
    const timer = setTimeout(() => {
      if (!entry.done) { entry.done = true; res('ERR\ttimeout'); }
    }, 25000);
    pending.push({
      done: false,
      res: (line) => { clearTimeout(timer); if (!entry.done) { entry.done = true; res(line); } },
    });
    py.stdin.write(`b64:${b64}\n`);
  }).then(parseSolve);
  return solveFn;
}

let cdpBrowser = null, ownedBrowser = null, persistentCtx = null;
let blockedBogusReqs = 0;
const isGo = (r) => r.method() === 'POST' && /ContentPlaceHolder1(%24|\$)btnGo=/.test(r.postData() || '');
const BOGUS_ASSET_RE = /\/LandRecordRural\.aspx\/(?:js|css|img|assets)\//i;
async function installRoutes(target) {
  // On /LandRecordRural.aspx/1000, relative <script src="js/..."> tags resolve to
  // /LandRecordRural.aspx/js/*.js, causing ASP.NET to re-render and serve the entire 266 KB form
  // page four times per form load. Fulfill them locally in 0 ms.
  await target.route(BOGUS_ASSET_RE, (route) => {
    blockedBogusReqs++;
    const u = route.request().url();
    const contentType = /\.css(?:$|\?)/i.test(u) ? 'text/css'
      : /\.(?:png|jpe?g|gif|ico)(?:$|\?)/i.test(u) ? 'image/png'
      : 'application/javascript';
    return route.fulfill({ status: 200, contentType, body: '' });
  });
}
const chromeLaunchArgs = () => ['--window-size=1400,1000', '--window-position=0,0', '--no-first-run',
  '--no-default-browser-check', '--disable-session-crashed-bubble',
  // env ANYROR_CHROME_ARGS: extra space-separated Chrome flags (district-run.mjs sets low-overhead ones). Unset: none.
  ...(process.env.ANYROR_CHROME_ARGS || '').split(/\s+/).filter(Boolean)];

async function getSharedBrowser() {
  if (CDP_URL) {
    if (!cdpBrowser) cdpBrowser = await chromium.connectOverCDP(CDP_URL);
    return { mode: 'cdp', browser: cdpBrowser, persistentCtx: null };
  }
  if (LANES > 1) {
    if (!ownedBrowser) ownedBrowser = await chromium.launch({ channel: 'chrome', headless: false, args: chromeLaunchArgs() });
    return { mode: 'launch', browser: ownedBrowser, persistentCtx: null };
  }
  if (!persistentCtx) {
    persistentCtx = await chromium.launchPersistentContext(resolve(ROOT, arg('profile', '.chrome-profile-anyror-auto')), {
      channel: 'chrome', headless: false, viewport: null, args: chromeLaunchArgs(),
    });
  }
  return { mode: 'persistent', browser: null, persistentCtx };
}

export const describeBlockedHtml = (html) => {
  const s = String(html || '');
  const title = ((s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
  const body = (s.match(/<body[^>]*>([\s\S]*)/i) || [, s])[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return `title="${title}" snippet="${body}" len=${s.length}`;
};
export const isBlockedHtml = (html) => {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  const body = (html.match(/<body[^>]*>([\s\S]*)/i) || [, html])[1].replace(/<[^>]+>/g, ' ').slice(0, 600);
  return /blocked|fortiweb|attack|denied/i.test(`${title} ${body}`);
};
export const isSinglePostBlockCandidate = (status, html) => status === 500 && isBlockedHtml(html);
export const extractAlertFromHtml = (html) => {
  const scripts = html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi);
  for (const sm of scripts) {
    const m = sm[1].match(/\balert\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1\s*\)/);
    if (!m) continue;
    return m[2]
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t')
      .replace(/\\(['"\\])/g, '$1');
  }
  return '';
};
export const classifyFetchError = classifyNetError;
const blockedError = (detail = '') => Object.assign(new Error(detail ? `WAF block page (${detail})` : 'WAF block page'), { blocked: true });

const SEL = {
  type: '#ContentPlaceHolder1_drpLandRecord', district: '#ContentPlaceHolder1_ddlDistrict',
  taluka: '#ContentPlaceHolder1_ddlTaluka', village: '#ContentPlaceHolder1_ddlVillage', survey: '#ContentPlaceHolder1_ddlSurveyNo',
};
const valueIs = ([sel, v, next]) => document.querySelector(sel)?.value === v && (!next || document.querySelector(next)?.options.length > 1);
const SUBMIT_TIMEOUT = 90000;            // btnGo POST → its response (a 302 or the form)
const DETAIL_TIMEOUT = 150000;           // 302 → the detail page committed (normal: ~21 s)

function parseFormInBrowser(html, baseUrl, prevToolkitHidden) {
  const doc = html ? new DOMParser().parseFromString(html, 'text/html') : document;
  const form = doc.getElementById('form1') || doc.forms[0];
  if (!form) return { ok: false };
  const action = new URL(form.getAttribute('action') || baseUrl, baseUrl).href;
  const fields = {};
  for (const el of form.querySelectorAll('input, select, textarea')) {
    if (!el.name || el.disabled) continue;
    if (el.tagName === 'INPUT') {
      const tp = (el.type || 'text').toLowerCase();
      if (tp === 'submit' || tp === 'button' || tp === 'image' || tp === 'reset' || tp === 'file') continue;
      if ((tp === 'checkbox' || tp === 'radio') && !el.checked) continue;
    }
    fields[el.name] = el.value ?? '';
  }
  const tkKey = 'ContentPlaceHolder1_ToolkitScriptManager1_HiddenField';
  if (prevToolkitHidden && tkKey in fields && !fields[tkKey]) fields[tkKey] = prevToolkitHidden;
  const goBtn = doc.getElementById('ContentPlaceHolder1_btnGo');
  const capIn = doc.querySelector('#ContentPlaceHolder1_txt_captcha_1, #ContentPlaceHolder1_txtCaptcha_1, input[id*="captcha" i][type="text"]');
  const capImg = doc.querySelector('#ContentPlaceHolder1_i_captcha_1') || doc.querySelector('img[src*="captcha" i]');
  const capM = (capImg?.getAttribute('src') || capImg?.src || '').match(/^data:image\/\w+;base64,(.+)$/);
  const val = (id) => doc.getElementById(id)?.value || '';
  const options = Array.from(doc.querySelectorAll('#ContentPlaceHolder1_ddlSurveyNo option'))
    .map((o) => ({ value: o.value, raw: o.textContent }))
    .filter((o) => o.value && o.value !== '-1' && o.value !== '0' && !/પસંદ|select/i.test(o.raw));
  return {
    ok: !!goBtn && options.length > 0,
    action,
    fields,
    goName: goBtn?.name || 'ctl00$ContentPlaceHolder1$btnGo',
    goValue: goBtn?.value || 'Get Record Detail',
    captchaField: capIn?.name || 'ctl00$ContentPlaceHolder1$txt_captcha_1',
    captchaB64: capM ? capM[1] : '',
    places: {
      type: val('ContentPlaceHolder1_drpLandRecord'),
      district: val('ContentPlaceHolder1_ddlDistrict'),
      taluka: val('ContentPlaceHolder1_ddlTaluka'),
      village: val('ContentPlaceHolder1_ddlVillage'),
    },
    options,
  };
}

const formStateValid = (fs) => Boolean(fs?.ok
  && fs.places?.type === LAND && fs.places?.district === DIST && fs.places?.taluka === TAL && fs.places?.village === VIL
  && fs.options?.length > 0 && fs.captchaB64);

function createLane(id, formStats) {
  let ctx = null, page = null, ownsCtx = false, lastDialog = '';
  let lastSubmitRedirected = false, docFromGo = false, submitFromGo = false;
  const usedCaptchas = new Set();
  let needFresh = true, formState = null;

  async function ensurePage() {
    if (page) return page;
    const sb = await getSharedBrowser();
    if (sb.persistentCtx) {
      ctx = sb.persistentCtx;
      ownsCtx = false;
      await installRoutes(ctx);
      page = ctx.pages()[0] || (await ctx.newPage());
    } else {
      // Isolated BrowserContext per lane/worker -> completely separate ASP.NET_SessionId cookie jar.
      ctx = await sb.browser.newContext({ viewport: { width: 1280, height: 800 } });
      ownsCtx = true;
      await installRoutes(ctx);
      page = await ctx.newPage();
    }
    page.on('dialog', async (d) => { lastDialog = d.message(); await d.dismiss().catch(() => {}); });
    page.on('request', (r) => {
      try { if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return; } catch { return; }
      const from = r.redirectedFrom();
      docFromGo = isGo(r);
      if (from && DETAIL_RE.test(r.url()) && isGo(from)) lastSubmitRedirected = true;
    });
    return page;
  }

  const retryEval = async (fn) => { try { return await fn(); } catch { await page.waitForTimeout(800); return fn(); } };
  const jitter = (ms) => page.waitForTimeout(ms + Math.floor(Math.random() * ms * 0.5));
  const settle = () => page.waitForTimeout(300 + Math.floor(Math.random() * 300));
  const waitMs = (ms) => page ? page.waitForTimeout(ms) : new Promise((r) => setTimeout(r, ms));
  const isBlocked = () => page ? page.evaluate(() => {
    const t = String(document.title || '').replace(/\s+/g, ' ').trim();
    const b = String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!/blocked|fortiweb|attack|denied/i.test(`${t} ${b.slice(0, 400)}`)) return '';
    return `page title="${t}" snippet="${b.slice(0, 140)}" url=${location.pathname}`;
  }).catch(() => '') : Promise.resolve('');

  async function postback(action, cond, condArg) {
    const nav = page.waitForEvent('framenavigated', { predicate: (f) => f === page.mainFrame(), timeout: 45000 })
      .then(() => page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {})).then(() => true, () => false);
    await action().catch(() => {});
    const navigated = await nav;
    { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
    if (!navigated) throw new Error('postback: no navigation within 45 s');
    if (cond) await page.waitForFunction(cond, condArg, { timeout: 30000 }).catch(async (e) => {
      if (/timeout/i.test(e.message)) throw e;
      await page.waitForTimeout(500);
      await page.waitForFunction(cond, condArg, { timeout: 30000 });
    });
    await settle();
  }

  async function cascadeToVillage() {
    await ensurePage();
    const go = () => page.goto(ANYROR_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await go().catch(async (e) => {
      if (!/interrupted by another navigation/i.test(e.message)) throw e;
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await go();
    });
    { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
    await settle();
    for (const [sel, v, next] of [[SEL.type, LAND, SEL.district], [SEL.district, DIST, SEL.taluka], [SEL.taluka, TAL, SEL.village], [SEL.village, VIL, SEL.survey]]) {
      if (await page.evaluate(valueIs, [sel, v, next]).catch(() => false)) continue;
      await postback(() => page.selectOption(sel, v), valueIs, [sel, v, next]);
    }
    formStats.cascade++;
    return retryEval(() => page.evaluate(() => {
      const t = (sel) => (document.querySelector(sel)?.selectedOptions?.[0]?.textContent || '').replace(/~~/g, '').trim();
      return { district: t('#ContentPlaceHolder1_ddlDistrict'), taluka: t('#ContentPlaceHolder1_ddlTaluka'), village: t('#ContentPlaceHolder1_ddlVillage') };
    }));
  }

  const readSurveyOptions = () => retryEval(() => page.$$eval('#ContentPlaceHolder1_ddlSurveyNo option', (os) => os
    .map((o) => ({ value: o.value, raw: o.textContent }))
    .filter((o) => o.value && o.value !== '-1' && o.value !== '0' && !/પસંદ|select/i.test(o.raw))));

  const captchaB64 = () => page.evaluate(() => {
    const img = document.querySelector('#ContentPlaceHolder1_i_captcha_1') || document.querySelector('img[src*="captcha" i]');
    const m = (img?.src || '').match(/^data:image\/\w+;base64,(.+)$/);
    return m ? m[1] : '';
  }).catch(() => '');

  async function formReady() {
    if (!FORM_RE.test(page.url())) return false;
    const ok = await page.evaluate(([S, L, d, t, v]) => {
      const val = (s) => document.querySelector(s)?.value;
      return val(S.type) === L && val(S.district) === d && val(S.taluka) === t && val(S.village) === v
        && document.querySelector(S.survey)?.options.length > 1 && !!document.getElementById('ContentPlaceHolder1_btnGo');
    }, [SEL, LAND, DIST, TAL, VIL]).catch(() => false);
    if (!ok) return false;
    const b64 = await captchaB64();
    return b64 ? (usedCaptchas.has(b64) ? 'stale' : true) : false;
  }

  async function syncFormStateFromDom() {
    const baseUrl = page.url();
    const prevTk = formState?.fields?.ContentPlaceHolder1_ToolkitScriptManager1_HiddenField || '';
    formState = await retryEval(() => page.evaluate(
      ({ src, b, tk }) => (0, eval)('(' + src + ')')(null, b, tk),
      { src: parseFormInBrowser.toString(), b: baseUrl, tk: prevTk },
    ));
    return formState;
  }

  async function syncFormStateFromHtml(html, baseUrl) {
    const prevTk = formState?.fields?.ContentPlaceHolder1_ToolkitScriptManager1_HiddenField || '';
    formState = await page.evaluate(
      ({ src, h, b, tk }) => (0, eval)('(' + src + ')')(h, b, tk),
      { src: parseFormInBrowser.toString(), h: html, b: baseUrl, tk: prevTk },
    );
    return formState;
  }

  async function browserFetchPost(actionUrl, paramsObj, timeoutMs) {
    const res = await page.evaluate(async ({ url, entries, ms }) => {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), ms);
      try {
        const body = new URLSearchParams(entries).toString();
        const r = await fetch(url, {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'follow',
          signal: ctrl.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        });
        return { ok: true, status: r.status, url: r.url, html: await r.text() };
      } catch (e) {
        return { ok: false, error: e.name === 'AbortError' ? `fetch timeout after ${ms / 1000} s` : e.message };
      } finally {
        clearTimeout(tid);
      }
    }, { url: actionUrl, entries: Object.entries(paramsObj), ms: timeoutMs });
    if (!res.ok) {
      if (classifyFetchError(res.error) === 'drop') {
        try {
          await page.goto(ANYROR_URL, { waitUntil: 'domcontentloaded', timeout: 25000 });
          { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
          needFresh = true;
          throw new Error(`fetch dropped (recovered on probe): ${res.error}`);
        } catch (ge) {
          if (ge.blocked) throw ge;
          const online = await hasInternet();
          if (!online || classifyNetError(ge.message) === 'offline') {
            throw Object.assign(new Error(`offline on probe: ${ge.message.split('\n')[0]}`), { offline: true });
          }
          if (online && isHardDrop(ge.message)) {
            throw Object.assign(new Error(`connection dropped on fetch + probe: ${ge.message.split('\n')[0]}`), { connDrop: true });
          }
          throw ge;
        }
      }
      throw new Error(res.error);
    }
    if (res.status === 403 || res.status === 429 || isBlockedHtml(res.html)) {
      const detail = `fetch status=${res.status} ${describeBlockedHtml(res.html)}`;
      if (isSinglePostBlockCandidate(res.status, res.html)) {
        try {
          await page.goto(ANYROR_URL, { waitUntil: 'domcontentloaded', timeout: 25000 });
          const probeBlk = await isBlocked();
          if (!probeBlk) {
            needFresh = true;
            throw Object.assign(new Error(`single-POST WAF signature reject (GET probe clean): ${detail}`), { postBlock: true });
          }
          throw blockedError(`${detail}; GET probe ALSO blocked: ${probeBlk}`);
        } catch (ge) {
          if (ge.blocked || ge.postBlock) throw ge;
          const online = await hasInternet();
          if (!online || classifyNetError(ge.message) === 'offline') {
            throw Object.assign(new Error(`offline during block probe: ${ge.message.split('\n')[0]}`), { offline: true });
          }
          throw blockedError(`${detail}; GET probe failed: ${ge.message.split('\n')[0]}`);
        }
      }
      throw blockedError(detail);
    }
    return res;
  }

  async function fetchRefreshCaptcha() {
    if (!formStateValid(formState)) return false;
    const params = { ...formState.fields, __EVENTTARGET: 'ctl00$ContentPlaceHolder1$lb_refresh_1', __EVENTARGUMENT: '' };
    params[formState.captchaField] = '';
    const r = await browserFetchPost(formState.action, params, 45000);
    await syncFormStateFromHtml(r.html, r.url || formState.action);
    return formStateValid(formState) && !usedCaptchas.has(formState.captchaB64);
  }

  async function refreshCaptcha() {
    const before = await captchaB64();
    await postback(
      () => page.evaluate(() => { try { __doPostBack('ctl00$ContentPlaceHolder1$lb_refresh_1', ''); } catch { /* not on this page */ } }),
      (b) => { const m = (document.querySelector('#ContentPlaceHolder1_i_captcha_1')?.src || '').match(/^data:image\/\w+;base64,(.+)$/); return !!m && m[1] !== b; },
      before,
    );
  }

  async function ensureForm() {
    await ensurePage();
    if (MODE === 'fetch') {
      if (needFresh) { await cascadeToVillage(); await syncFormStateFromDom(); needFresh = false; return 'cascade'; }
      if (formStateValid(formState)) {
        if (!usedCaptchas.has(formState.captchaB64)) { formStats.reuse++; return 'reuse'; }
        if (await fetchRefreshCaptcha()) { formStats.refresh++; return 'refresh'; }
      }
      await cascadeToVillage();
      await syncFormStateFromDom();
      needFresh = false;
      return 'cascade';
    }
    if (needFresh) { await cascadeToVillage(); needFresh = false; return 'cascade'; }
    let r = await formReady();
    if (r === true && docFromGo) r = 'stale';
    if (r === true) { formStats.reuse++; return 'reuse'; }
    if (DETAIL_RE.test(page.url()) && lastSubmitRedirected && !submitFromGo) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForURL((u) => !DETAIL_RE.test(u.href), { timeout: 10000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
      r = await formReady();
      if (r === true) { await settle(); formStats.back++; return 'back'; }
      if (/^chrome-error:/.test(page.url())) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
        r = await formReady();
        if (r === true) { await settle(); formStats.reload++; return 'reload'; }
      }
    }
    if (r === 'stale') {
      try {
        await refreshCaptcha();
        if ((await formReady()) === true) { formStats.refresh++; return 'refresh'; }
      } catch (e) { if (e.blocked) throw e; }
    }
    await cascadeToVillage();
    return 'cascade';
  }

  const prefix = LANES > 1 ? `[L${id + 1}] ` : '';

  async function selectSurvey(s, how) {
    const opts = MODE === 'fetch' && formStateValid(formState) ? formState.options : await readSurveyOptions();
    let o = findOption(opts, s);
    if (!o && how !== 'cascade') {
      log(`${prefix}    not in the carried-over dropdown — fresh cascade to confirm`);
      await cascadeToVillage();
      if (MODE === 'fetch') await syncFormStateFromDom();
      how = 'cascade';
      o = findOption(MODE === 'fetch' ? formState.options : await readSurveyOptions(), s);
    }
    if (!o) throw Object.assign(new Error('survey no longer in the dropdown'), { permanent: true });
    if (MODE !== 'fetch') await page.selectOption(SEL.survey, o.value);
    return { how, value: o.value };
  }

  async function submitOutcome(navCount) {
    const t0 = Date.now();
    let formAt = 0, wake = null;
    const signal = () => { if (wake) { const w = wake; wake = null; w(); } };
    const onNav = (f) => { if (f === page.mainFrame()) signal(); };
    const onDom = () => signal();
    const onDlg = () => signal();
    page.on('framenavigated', onNav);
    page.on('domcontentloaded', onDom);
    page.on('dialog', onDlg);
    try {
      for (;;) {
        if (DETAIL_RE.test(page.url())) {
          await page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {});
          return true;
        }
        if (lastSubmitRedirected) {
          const elapsed = Date.now() - t0;
          if (elapsed > DETAIL_TIMEOUT) throw new Error(`captcha accepted (302) but the detail page did not load in ${DETAIL_TIMEOUT / 1000} s`);
          await new Promise((res) => { wake = res; setTimeout(signal, Math.min(500, Math.max(50, DETAIL_TIMEOUT - elapsed))); });
          continue;
        }
        const landed = navCount() > 0 && await page.evaluate(() => document.readyState !== 'loading').catch(() => false);
        if (landed || (navCount() === 0 && lastDialog)) {
          formAt ||= Date.now();
          if ((lastDialog && Date.now() - formAt > 600) || Date.now() - formAt > 3000) return false;
        } else if (Date.now() - t0 > SUBMIT_TIMEOUT) {
          throw new Error(`no response to the submit in ${SUBMIT_TIMEOUT / 1000} s`);
        }
        const waitMs = formAt ? (lastDialog ? 150 : 500) : 500;
        await new Promise((res) => { wake = res; setTimeout(signal, waitMs); });
      }
    } finally {
      page.off('framenavigated', onNav);
      page.off('domcontentloaded', onDom);
      page.off('dialog', onDlg);
    }
  }

  async function solveAndSubmitFetch(value) {
    const solve = startSolver();
    const tries = [];
    for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
      if (!formStateValid(formState)) {
        if (!(await fetchRefreshCaptcha())) throw new Error('form state invalid before submit');
      }
      const b64 = formState.captchaB64;
      if (!b64) throw new Error('no captcha image on page');
      const { text, conf } = await solve(b64);
      tries.push(`${text}@${conf.toFixed(2)}`);
      log(`${prefix}    captcha try ${t}: ${text} (conf ${conf.toFixed(3)})`);
      if (DRY) return { ok: false, dry: true, tries };

      usedCaptchas.add(b64);
      if (usedCaptchas.size > 20) usedCaptchas.delete(usedCaptchas.values().next().value);

      const params = { ...formState.fields };
      params.__EVENTTARGET = '';
      params.__EVENTARGUMENT = '';
      const surveyField = Object.keys(params).find((k) => k.endsWith('$ddlSurveyNo')) || 'ctl00$ContentPlaceHolder1$ddlSurveyNo';
      params[surveyField] = value;
      params[formState.captchaField] = text;
      params[formState.goName] = formState.goValue;

      const r = await browserFetchPost(formState.action, params, DETAIL_TIMEOUT);
      if (DETAIL_RE.test(r.url) && r.html.includes('ContentPlaceHolder1_lblSurveyNo')) {
        log(`${prefix}    → accepted`);
        return { ok: true, tries, html: r.html };
      }
      const dlg = extractAlertFromHtml(r.html);
      log(`${prefix}    → rejected${dlg ? ` ("${dlg.split('\n')[0].slice(0, 70)}")` : ' (no alert)'}`);
      if (dlg && ANSWER_DIALOG.test(dlg)) return { ok: false, answered: dlg.replace(/\s+/g, ' ').trim().slice(0, 200), tries };
      await syncFormStateFromHtml(r.html, r.url || formState.action);
      if (!formStateValid(formState) || usedCaptchas.has(formState.captchaB64)) {
        await jitter(1200);
        if (!(await fetchRefreshCaptcha())) throw new Error('captcha refresh failed after rejection');
      } else {
        await jitter(1200);
      }
    }
    return { ok: false, tries };
  }

  async function solveAndSubmit(value) {
    if (MODE === 'fetch') return solveAndSubmitFetch(value);
    const solve = startSolver();
    const tries = [];
    for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
      const b64 = await captchaB64();
      if (!b64) throw new Error('no captcha image on page');
      const { text, conf } = await solve(b64);
      tries.push(`${text}@${conf.toFixed(2)}`);
      log(`${prefix}    captcha try ${t}: ${text} (conf ${conf.toFixed(3)})`);
      if (DRY) return { ok: false, dry: true, tries };

      lastDialog = '';
      lastSubmitRedirected = false;
      submitFromGo = docFromGo;
      if (await page.$eval(SEL.survey, (e) => e.value).catch(() => '') !== value) await page.selectOption(SEL.survey, value);
      await page.fill('#ContentPlaceHolder1_txtCaptcha_1, input[id*="captcha" i][type="text"]', text);
      await settle();
      usedCaptchas.add(b64);
      if (usedCaptchas.size > 20) usedCaptchas.delete(usedCaptchas.values().next().value);
      let navs = 0;
      const onNav = (f) => { if (f === page.mainFrame()) navs++; };
      page.on('framenavigated', onNav);
      try {
        await page.click('#ContentPlaceHolder1_btnGo', { noWaitAfter: true, timeout: 20000 });
        if (await submitOutcome(() => navs)) { log(`${prefix}    → accepted`); return { ok: true, tries }; }
      } finally { page.off('framenavigated', onNav); }
      log(`${prefix}    → rejected${lastDialog ? ` ("${lastDialog.split('\n')[0].slice(0, 70)}")` : ' (no alert)'}`);
      if (lastDialog && ANSWER_DIALOG.test(lastDialog)) return { ok: false, answered: lastDialog.replace(/\s+/g, ' ').trim().slice(0, 200), tries };
      { const blk = await isBlocked(); if (blk) throw blockedError(blk); }
      await jitter(1500);
      await refreshCaptcha();
    }
    return { ok: false, tries };
  }

  async function capture(s, place) {
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    return renderDetailArtifacts(page, s, place, await page.content());
  }

  return {
    id, prefix,
    ensurePage,
    isBlocked,
    cascadeToVillage,
    readSurveyOptions,
    syncFormStateFromDom,
    ensureForm,
    selectSurvey,
    solveAndSubmit,
    capture,
    settle,
    jitter,
    waitMs,
    markNeedFresh(v = true) { needFresh = v; },
    async close() { if (ownsCtx && ctx) await ctx.close().catch(() => {}); ctx = page = null; },
  };
}

// ---------------------------------------------------------------------------- catalogue
async function loadCatalog(lane) {
  if (existsSync(CATALOG) && !flag('refresh-catalog')) return JSON.parse(readFileSync(CATALOG, 'utf8'));
  log(`reading the survey dropdown for ${NAME} (${PID}) from the live cascade…`);
  const names = await lane.cascadeToVillage();
  lane.markNeedFresh(false);
  const opts = await lane.readSurveyOptions();
  if (!opts.length) throw new Error('survey dropdown came back empty');
  const byTok = new Map();
  const options = opts.map((o) => {
    const token = surveyToken(o.raw);
    const dupOf = byTok.get(token);
    if (!dupOf) byTok.set(token, o.raw);
    return { value: o.value, raw: o.raw, token, ...(dupOf !== undefined ? { duplicate_of: dupOf } : {}) };
  });
  const cat = { place_id: PID, district: DIST, taluka: TAL, village: VIL, name: NAME, names,
    source: `${ANYROR_URL} record type ${LAND}, #ContentPlaceHolder1_ddlSurveyNo`, read_at: ts(), count: options.length, options };
  writeJsonAtomic(CATALOG, cat);
  const dups = options.filter((o) => o.duplicate_of !== undefined);
  log(`  ${options.length} options cached → ${CATALOG}${dups.length ? `  (${dups.length} share a token with an earlier option — fetched once)` : ''}`);
  // Cross-check against the app's bundled list for the same village, when there is one.
  const asset = join(ROOT, 'apps/android/app/src/main/assets/surveys', `${DIST}_${TAL}_${VIL}.json`);
  if (existsSync(asset)) {
    const a = new Set(JSON.parse(readFileSync(asset, 'utf8')).map(surveyToken));
    const live = new Set(options.map((o) => o.token));
    log(`  vs app asset ${DIST}_${TAL}_${VIL}.json: ${a.size} tokens there, ${live.size} live, ${[...live].filter((t) => !a.has(t)).length} new, ${[...a].filter((t) => !live.has(t)).length} gone`);
  }
  await lane.jitter(1500);
  return cat;
}

// ---------------------------------------------------------------------------- what is already held
function corpusHas(tok) {
  const dir = join(OUT, dirToken(tok));
  if (!existsSync(dir)) return false;
  const files = readdirSync(dir);
  return files.includes(`anyror_${dirToken(tok)}.html`) && files.includes(`anyror_${dirToken(tok)}.json`)
    && files.some((f) => f.endsWith('_Integrated.pdf'));
}
async function landDbTokens() {
  // Read-only, and only an INTEGRATED record whose page bytes this laptop holds counts — the
  // same rule as land.mjs surveysWithGaps.
  if (!existsSync(DB_PATH)) return new Set();
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const rows = db.prepare(`SELECT s.token AS token, r.blob_sha AS sha FROM survey s JOIN record_set r ON r.survey_uid = s.uid
      WHERE s.place_id = ? AND s.deleted = 0 AND r.deleted = 0 AND r.record_type = 'INTEGRATED'`).all(PID);
    db.close();
    return new Set(rows.filter((r) => r.sha && existsSync(join(BLOBS, r.sha.slice(0, 2), r.sha))).map((r) => r.token));
  } catch (e) { log(`  (land.db not read: ${e.message.split('\n')[0]})`); return new Set(); }
}

// ---------------------------------------------------------------------------- one survey
const findOption = (opts, s) => opts.find((x) => x.value === s.value && x.raw === s.raw)
  || opts.find((x) => x.raw === s.raw)
  || opts.find((x) => surveyToken(x.raw) === s.token);

/**
 * The current holders, from the "Ownership Details (ખાતેદારની વિગતો)" grid #grdKhata. Runs in the
 * page (passed to page.evaluate), on the pristine DOM. Layout, confirmed on 43 saved pages:
 *   col 0 "ખાતા નંબર | ક્ષેત્રફળ | આકાર |"   col 1 "નોંધ નંબરો તથા ખાતેદાર"
 *   rows above the "-----" rule: the survey's entry-number list (not holders)
 *   then per khata: a row whose col 0 is "<khata> | <area> | <assessment>", followed by one holder
 *   per col-1 line, often ending in "(<entry no>)" — the entry that recorded that holder.
 * Every string is verbatim Gujarati (the site's પ-for-૫ quirk included); nothing is transliterated.
 * `share_or_note` is the trailing parenthesised text, when there is one; `raw` is the whole line.
 */
function readOwners() {
  const t = document.getElementById('ContentPlaceHolder1_grdKhata');
  if (!t) return { khatas: [], owners: [] };
  const clean = (s) => (s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const rows = Array.from(t.rows).filter((r) => !r.querySelector('th')).map((r) => Array.from(r.cells).map((c) => clean(c.innerText)));
  const khatas = [];
  let started = false, cur = null;
  for (const [c0 = '', c1 = ''] of rows) {
    if (/^-{5,}$/.test(c0) || /^-{5,}$/.test(c1)) { started = true; continue; }
    if (!started) continue;
    if (c0) {
      const [khata_no = '', area = '', assessment = ''] = c0.split('|').map((x) => x.trim());
      cur = { khata_no, area, assessment, owners: [] };
      khatas.push(cur);
    }
    if (!c1 || !cur) continue;
    const m = c1.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    cur.owners.push({ name: m ? m[1] : c1, share_or_note: m ? m[2] : '', raw: c1 });
  }
  return { khatas, owners: khatas.flatMap((k) => k.owners.map((o) => ({ ...o, khata_no: k.khata_no }))) };
}

async function extractDetailData(targetPage) {
  return targetPage.evaluate((readOwnersFnSrc) => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const grab = (re) => (document.body.innerText.match(re) || [, ''])[1]?.trim() || '';
    const grid = (id) => {
      const t = document.getElementById(id);
      if (!t) return [];
      return Array.from(t.rows).slice(1).map((r) => Array.from(r.cells).map((c) => clean(c.innerText))).filter((r) => r.some(Boolean));
    };
    const g = document.getElementById('ContentPlaceHolder1_gvEntryResult');
    const rows = !g ? [] : Array.from(g.querySelectorAll("a[href*='Select$']")).map((a) => {
      const m = a.getAttribute('href').match(/Select\$(\d+)/);
      return m ? { index: +m[1], number: (a.textContent || '').trim(), red: /color:Red/i.test((a.getAttribute('style') || '').replace(/\s/g, '')) } : null;
    }).filter(Boolean);
    const meta = {
      // Display only — the site renders the LETTER પ where the digit ૫ belongs on this label.
      // Identity is the dropdown string's surveyToken, never this.
      survey_label: clean(document.getElementById('ContentPlaceHolder1_lblSurveyNo')?.innerText),
      village_label: clean(document.getElementById('ContentPlaceHolder1_lblVillage')?.innerText),
      taluka_label: clean(document.getElementById('ContentPlaceHolder1_lblTaluka')?.innerText),
      district_label: clean(document.getElementById('ContentPlaceHolder1_lblDistrict')?.innerText),
      total_area: clean(document.getElementById('ContentPlaceHolder1_lblTotArea')?.innerText) || grab(/Total Area[^:]*:\s*([^\n]+)/i),
      total_assessment: clean(document.getElementById('ContentPlaceHolder1_lblTotAss')?.innerText),
      tenure: clean(document.getElementById('ContentPlaceHolder1_lblTenure')?.innerText),
      land_use: clean(document.getElementById('ContentPlaceHolder1_lblLanduse')?.innerText),
      as_of: grab(/તા\.\s*([0-9/]+ [0-9:]+)\s*ની સ્થિતિએ/),
      computerised_entries: grid('ContentPlaceHolder1_grdcmputerentry'),
      // The registered-deed table rides on this same page; it is read, never followed.
      deeds: grid('ContentPlaceHolder1_gvgarviProDet'),
    };
    const holders = (0, eval)('(' + readOwnersFnSrc + ')')();
    return { rows, meta, holders };
  }, readOwners.toString());
}

async function renderDetailArtifacts(targetPage, s, place, htmlContent) {
  const tok = dirToken(s.token);
  const dir = join(OUT, tok);
  mkdirSync(dir, { recursive: true });
  await targetPage.waitForSelector('#ContentPlaceHolder1_lblSurveyNo', { state: 'attached', timeout: 15000 }).catch(() => {});
  await targetPage.evaluate(() => Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 2000))])).catch(() => {});
  const { rows, meta, holders } = await extractDetailData(targetPage);
  writeFileSync(join(dir, `anyror_${tok}.html`), htmlContent);
  writeFileSync(join(dir, `anyror_${tok}.json`), JSON.stringify({
    survey: s.raw, survey_token: s.token, token: tok, option_value: s.value, place_id: PID, ...place,
    ...meta, khata_no: holders.khatas.map((k) => k.khata_no).filter(Boolean).join(', '),
    owners: holders.owners, khatas: holders.khatas, entry_index: rows, fetched_at: ts(),
  }, null, 1));
  const pdfPath = join(dir, `AnyRoR_${tok}_Integrated.pdf`);
  await applyCleanFormat(targetPage, meta.survey_label || s.raw.replace(/~~/g, '').trim(), place);
  await targetPage.pdf({ path: pdfPath, ...PDF_OPTS });
  return { dir, entries: rows.length, deeds: meta.deeds.length, owners: holders.owners.length, area: meta.total_area };
}

function loadCssAssetMap() {
  const base = join(ROOT, 'assets/anyror-css');
  const map = new Map();
  if (!existsSync(base)) return map;
  const walk = (dir, prefix) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, rel);
      else {
        const ct = /\.css$/i.test(ent.name) ? 'text/css'
          : /\.woff2$/i.test(ent.name) ? 'font/woff2'
          : /\.woff$/i.test(ent.name) ? 'font/woff'
          : /\.ttf$/i.test(ent.name) ? 'font/ttf'
          : /\.svg$/i.test(ent.name) ? 'image/svg+xml'
          : 'application/octet-stream';
        map.set('/' + rel, { contentType: ct, body: readFileSync(full) });
      }
    }
  };
  walk(base, '');
  return map;
}

let pdfCtx = null, pdfQueue = null;
function createPdfQueue(st) {
  const assets = loadCssAssetMap();
  let pdfPage = null, currentHtml = '', chain = Promise.resolve();
  async function ensurePdfPage() {
    if (pdfPage) return pdfPage;
    const sb = await getSharedBrowser();
    if (sb.browser) {
      pdfCtx = await sb.browser.newContext({ viewport: { width: 1123, height: 900 } });
      pdfPage = await pdfCtx.newPage();
    } else {
      pdfCtx = sb.persistentCtx;
      pdfPage = await sb.persistentCtx.newPage();
    }
    await pdfPage.route('**/*', (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === 'anyror.local') {
        if (u.pathname === '/Information_pages/detail.html') {
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: currentHtml });
        }
        const hit = assets.get(u.pathname);
        if (hit) return route.fulfill({ status: 200, contentType: hit.contentType, body: hit.body });
      }
      return route.fulfill({ status: 200, contentType: 'text/plain', body: '' });
    });
    return pdfPage;
  }
  return {
    enqueue(job) {
      const p = chain.then(async () => {
        const pg = await ensurePdfPage();
        currentHtml = /<base /i.test(job.html)
          ? job.html
          : job.html.replace(/<head([^>]*)>/i, '<head$1><base href="http://anyror.local/Information_pages/">');
        const tCap = Date.now();
        await pg.goto('http://anyror.local/Information_pages/detail.html', { waitUntil: 'domcontentloaded', timeout: 15000 });
        const c = await renderDetailArtifacts(pg, job.s, job.place, job.html);
        const capMs = Date.now() - tCap;
        Object.assign(job.rec, { status: 'done', via: 'fetch', at: ts(), elapsed_s: +((Date.now() - job.t0) / 1000).toFixed(1) });
        delete job.rec.why; delete job.rec.permanent;
        surveyLog(job.s, 'done', job.fetchDoneMs - job.t0, `captcha ${job.tries.join(',')} entries=${c.entries} deeds=${c.deeds} owners=${c.owners} form=${job.how}`);
        saveState(st);
        log(`${job.prefix || ''}  saved → output/${dirToken(job.s.token)}/  (entries ${c.entries}, deeds ${c.deeds}, owners ${c.owners}, area ${c.area || '—'}, cap=${(capMs / 1000).toFixed(1)}s)`);
      }).catch((e) => {
        log(`${job.prefix || ''}  PDF/JSON ERROR (${job.s.token}): ${e.message.split('\n')[0]}`);
        Object.assign(job.rec, { status: 'failed', why: `local render: ${e.message.split('\n')[0].slice(0, 180)}`, at: ts(), sessions: (job.rec.sessions || 0) + 1 });
        surveyLog(job.s, 'error', Date.now() - job.t0, `local render: ${e.message.split('\n')[0].slice(0, 180)}`);
        saveState(st);
      });
      chain = p;
      return p;
    },
    drain() { return chain; },
  };
}

async function shutdown(code, lanes = []) {
  try { await pdfQueue?.drain(); } catch { /* logged per job */ }
  try { py?.stdin.end(); } catch { /* gone */ }
  try { solverSock?.end(); } catch { /* gone */ }
  await Promise.allSettled(lanes.map((l) => l.close()));
  if (pdfCtx && pdfCtx !== persistentCtx) await pdfCtx.close().catch(() => {});
  if (persistentCtx) await persistentCtx.close().catch(() => {});
  if (ownedBrowser) await ownedBrowser.close().catch(() => {});
  if (cdpBrowser) await cdpBrowser.close().catch(() => {});
  process.exit(code);
}

// ---------------------------------------------------------------------------- main
async function main() {
  let exitCode = 0;
  const formStats = { reuse: 0, back: 0, reload: 0, refresh: 0, cascade: 0 };
  const lanes = [];
  try {
    const lane0 = createLane(0, formStats);
    lanes.push(lane0);
    const cat = await loadCatalog(lane0);
    const place = {
      district: arg('district-name', KNOWN[DIST] || cat.names?.district || DIST),
      taluka: arg('taluka-name', KNOWN[`${DIST}/${TAL}`] || cat.names?.taluka || TAL),
      village: NAME,
    };

    const st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { place_id: PID, name: NAME, surveys: {} };
    const inDb = await landDbTokens();
    cat.options.forEach((o, i) => {
      if (o.duplicate_of !== undefined) return;
      if (!st.surveys[o.token]) st.surveys[o.token] = { raw: o.raw, value: o.value, pos: i, status: 'pending', sessions: 0 };
      const s = st.surveys[o.token];
      if (s.status === 'done' || s.status === 'skipped') return;
      if (corpusHas(o.token)) Object.assign(s, { status: 'done', via: 'corpus', at: s.at || ts() });
      else if (inDb.has(o.token)) Object.assign(s, { status: 'skipped', why: 'INTEGRATED already held in land.db', at: ts() });
    });
    if (!DRY) saveState(st);

    const all = Object.entries(st.surveys).map(([token, s]) => ({ token, ...s })).sort((a, b) => a.pos - b.pos)
      .filter((s) => s.pos >= FROM);
    const targets = [...all.filter((s) => s.status === 'pending'), ...all.filter(retryable)].slice(0, MAX);
    const sum = summarize(st);
    log(`${NAME} ${PID}: ${sum.total} surveys — done ${sum.done}, skipped ${sum.skipped}, failed ${sum.failed}, remaining ${sum.remaining}`);
    log(`this session: ${targets.length} survey(s)${FROM ? ` from position ${FROM}` : ''}${LANES > 1 ? ` across ${Math.min(LANES, Math.max(1, targets.length))} lanes` : ''} (mode=${MODE})${DRY ? '   [DRY RUN — cascade + solve, never submit]' : ''}`);
    if (!targets.length) { log('nothing pending.'); await shutdown(0, lanes); }

    pdfQueue = MODE === 'fetch' ? createPdfQueue(st) : null;
    const laneCount = Math.min(LANES, targets.length);
    for (let k = 1; k < laneCount; k++) lanes.push(createLane(k, formStats));

    let nextIdx = 0, consecutiveErrors = 0, consecutiveDrops = 0, consecutiveOffline = 0, postBlocks = 0, aborted = false;
    async function runWorkerLane(lane) {
      if (lane.id > 0) await lane.waitMs(lane.id * (3000 + Math.floor(Math.random() * 2000)));
      while (!aborted) {
        const i = nextIdx++;
        if (i >= targets.length) break;
        const s = targets[i];
        const rec = st.surveys[s.token];
        const t0 = Date.now();
        let how = '';
        log(`\n${lane.prefix}[${i + 1}/${targets.length}] ${s.raw.replace(/~~/g, '').trim()}  (${s.token})`);
        try {
          await lane.ensurePage();
          { const blk = await lane.isBlocked(); if (blk) throw blockedError(blk); }
          const picked = await lane.selectSurvey(s, await lane.ensureForm());
          how = picked.how;
          log(`${lane.prefix}    form: ${how} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
          await lane.settle();
          const tSub = Date.now();
          const r = await lane.solveAndSubmit(picked.value);
          const subMs = Date.now() - tSub;
          if (r.dry) { surveyLog(s, 'dry', Date.now() - t0, `solve ${r.tries.join(',')} form=${how}`); consecutiveErrors = 0; consecutiveDrops = 0; consecutiveOffline = 0; }
          else if (r.ok && MODE === 'fetch') {
            log(`${lane.prefix}    fetched in ${(subMs / 1000).toFixed(1)}s — queued local JSON/PDF`);
            pdfQueue.enqueue({ s, rec, place, html: r.html, t0, fetchDoneMs: Date.now(), tries: r.tries, how, prefix: lane.prefix });
            consecutiveErrors = 0; consecutiveDrops = 0; consecutiveOffline = 0;
          } else if (r.ok) {
            const tCap = Date.now();
            const c = await lane.capture(s, place);
            const capMs = Date.now() - tCap;
            Object.assign(rec, { status: 'done', via: 'fetch', at: ts(), elapsed_s: +((Date.now() - t0) / 1000).toFixed(1) });
            delete rec.why; delete rec.permanent;
            surveyLog(s, 'done', Date.now() - t0, `captcha ${r.tries.join(',')} entries=${c.entries} deeds=${c.deeds} owners=${c.owners} form=${how}`);
            log(`${lane.prefix}  saved → output/${dirToken(s.token)}/  (entries ${c.entries}, deeds ${c.deeds}, owners ${c.owners}, area ${c.area || '—'}, submit=${(subMs / 1000).toFixed(1)}s, cap=${(capMs / 1000).toFixed(1)}s)`);
            consecutiveErrors = 0; consecutiveDrops = 0; consecutiveOffline = 0;
          } else if (r.answered) {
            Object.assign(rec, { status: 'failed', permanent: true, why: `site answered: ${r.answered}`, at: ts(), sessions: (rec.sessions || 0) + 1 });
            surveyLog(s, 'answered', Date.now() - t0, r.answered);
            consecutiveErrors = 0; consecutiveDrops = 0; consecutiveOffline = 0;
          } else {
            Object.assign(rec, { status: 'failed', why: `captcha rejected ${MAX_CAPTCHA_TRIES}×`, at: ts(), sessions: (rec.sessions || 0) + 1 });
            surveyLog(s, 'failed', Date.now() - t0, `captcha ${r.tries.join(',')}`);
            consecutiveDrops = 0; consecutiveOffline = 0;
            consecutiveErrors++;
          }
        } catch (e) {
          const blk = e.blocked ? e.message : await lane.isBlocked();
          if (blk) {
            const detail = String(blk).slice(0, 220);
            surveyLog(s, 'waf-block', Date.now() - t0, detail);
            log(`${lane.prefix}WAF BLOCK (${detail}) — stopping the session. Do not retry; wait it out.`);
            exitCode = 3;
            aborted = true;
            break;
          }
          lane.markNeedFresh(true);
          if (e.postBlock) {
            consecutiveDrops = 0;
            consecutiveOffline = 0;
            log(`${lane.prefix}  POST-BLOCK (GET clean; regenerating __VIEWSTATE via fresh cascade): ${e.message.slice(0, 180)}`);
            surveyLog(s, DRY ? 'dry-error' : 'post-block', Date.now() - t0, e.message.slice(0, 200));
            if (++postBlocks >= 2) {
              log(`${lane.prefix}${postBlocks} single-POST WAF blocks in one session — resting village only (exit 6).`);
              exitCode = 6;
              aborted = true;
              break;
            }
            await lane.waitMs(5000 + Math.floor(Math.random() * 3000));
          } else if (e.offline || classifyNetError(e.message) === 'offline') {
            consecutiveDrops = 0;
            log(`${lane.prefix}  OFFLINE: ${e.message.split('\n')[0]}`);
            surveyLog(s, DRY ? 'dry-error' : 'offline', Date.now() - t0, e.message.split('\n')[0].slice(0, 200));
            if ((++consecutiveOffline >= 2 && !(await hasInternet())) || ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              log('network offline — ending session (exit 4).');
              exitCode = 4;
              aborted = true;
              break;
            }
          } else if (e.connDrop) {
            // Leave survey pending; repeated connection drops on fetch + probe look like a silent WAF drop.
            consecutiveOffline = 0;
            log(`${lane.prefix}  CONN DROP: ${e.message.split('\n')[0]}`);
            surveyLog(s, DRY ? 'dry-error' : 'conn-drop', Date.now() - t0, e.message.split('\n')[0].slice(0, 200));
            if (++consecutiveDrops >= 2) {
              surveyLog(s, 'waf-block', Date.now() - t0, 'repeated connection drop');
              log(`${lane.prefix}repeated connection drops — treating as WAF block (exit 3).`);
              exitCode = 3;
              aborted = true;
              break;
            }
          } else {
            consecutiveDrops = 0;
            consecutiveOffline = 0;
            log(`${lane.prefix}  ERROR: ${e.message.split('\n')[0]}`);
            if (!DRY) Object.assign(rec, { status: 'failed', why: e.message.split('\n')[0].slice(0, 200), at: ts(),
              sessions: (rec.sessions || 0) + 1, ...(e.permanent ? { permanent: true } : {}) });
            surveyLog(s, DRY ? 'dry-error' : 'error', Date.now() - t0, e.message.split('\n')[0].slice(0, 200));
            if (++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              log(`${consecutiveErrors} consecutive errors — ending the session (exit 4).`);
              exitCode = 4;
              aborted = true;
              break;
            }
          }
        } finally {
          if (!DRY) saveState(st);
        }
        if (!aborted && nextIdx < targets.length && JITTER_MAX > 0) {
          await lane.waitMs(JITTER_MIN + Math.floor(Math.random() * (JITTER_MAX - JITTER_MIN + 1)));
        }
      }
    }

    await Promise.all(lanes.map(runWorkerLane));
    await pdfQueue?.drain();
    const end = summarize(st);
    log(`\nsession over: done ${end.done}, skipped ${end.skipped}, failed ${end.failed} (${end.failed_retryable} will be retried), remaining ${end.remaining}`);
    log(`form state: ${Object.entries(formStats).map(([k, v]) => `${k} ${v}`).join(', ')}, bogus_blocked=${blockedBogusReqs}`);
  } catch (e) {
    const laneBlk = (await Promise.all(lanes.map((l) => l.isBlocked()))).find(Boolean);
    if (e.blocked || laneBlk) {
      log(`WAF BLOCK (${e.blocked ? e.message : laneBlk}) — stopping. Do not retry; wait it out.`);
      exitCode = 3;
    } else if (e.offline || classifyNetError(e.message) === 'offline' || !(await hasInternet())) {
      log('Network offline during startup — ending session (exit 4).');
      exitCode = 4;
    } else {
      console.error(e.stack || e.message);
      exitCode = 1;
    }
  }
  await shutdown(exitCode, lanes);
}

if (isMain) main();
