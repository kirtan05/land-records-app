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
// Target list: the village's full survey dropdown, read from the live cascade ONCE and cached at
// data/catalog/village-surveys/<Name>.json — option value and option text VERBATIM ("226/p૧ ~~ ",
// trailing space and all). Identity is surveyToken() from packages/core/identity.mjs; nothing is
// ever stripped out of a survey string.
//
// Resume: output/_village-state/<Name>.json holds pending/done/failed/skipped per survey token. A
// survey whose trio is already in output/, or whose INTEGRATED record (with its bytes) is already
// in land.db, is skipped. One line per survey goes to output/village-anyror-<Name>.log.
//
// Pacing is run-anyror-auto.mjs's, which is the authority: headed persistent Chrome on
// .chrome-profile-anyror-auto, one fresh cascade per survey, 8–14 s jitter between surveys, gentle
// jitter between postbacks, at most MAX_CAPTCHA_TRIES solves per survey (one per page state, the
// captcha read from the DOM and never re-fetched), and the whole session ABORTS with exit code 3 on
// the first WAF block page. There is no retry-on-block anywhere — packages/captcha/runners/
// village-loop.sh stops for good on exit 3.
//
// Exit codes: 0 session finished (or nothing pending) · 3 WAF block · 4 too many consecutive
// errors (network/site down — the loop tries again after its long pause) · 1 crash.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, renameSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyCleanFormat, PDF_OPTS } from '../../anyror/format.mjs';
import { surveyToken, placeId } from '../../core/identity.mjs';
import { REPO } from '../../core/repo-root.mjs';

const ROOT = REPO;
const OUT = join(ROOT, 'output');
const URL = 'https://anyror.gujarat.gov.in/LandRecordRural.aspx/1000';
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
// English place names for the PDF header. Defaults only for Anand/Umreth; elsewhere the Gujarati
// names read off the cascade are used unless --district-name/--taluka-name are given.
const KNOWN = { '15': 'Anand', '15/03': 'Umreth' };

const PID = placeId(DIST, TAL, VIL);                      // gj:15:03:027
const CATALOG = join(ROOT, 'data/catalog/village-surveys', `${NAME}.json`);
const STATE_DIR = join(OUT, '_village-state');
const STATE = join(STATE_DIR, `${NAME}.json`);
const SURVEY_LOG = join(OUT, `village-anyror-${NAME}.log`);
const DB_PATH = process.env.LAND_DB || join(ROOT, 'land.db');
const BLOBS = join(ROOT, 'blobs');

const ANSWER_DIALOG = /નોંધ|રેકર્ડ|મળેલ નથી|મામલતદાર|હકપત્રક|કમ્પ્યૂટરાઇઝડ/;   // from land.mjs: a land-record ANSWER, not a bad captcha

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

if (flag('status')) {
  if (!existsSync(STATE)) { log(`no state yet: ${STATE}`); process.exit(0); }
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  log(JSON.stringify(summarize(st)));
  process.exit(0);
}

// ---------------------------------------------------------------------------- solver + browser (lazy)
let py = null, solveFn = null;
function startSolver() {
  if (solveFn) return solveFn;
  const PY = join(ROOT, 'packages/captcha/.venv/bin/python');
  const INFER = join(ROOT, 'packages/captcha/pipeline/infer.py');
  const MODEL = join(ROOT, 'packages/captcha/model/anyror_cnn_real.onnx');
  for (const p of [PY, INFER, MODEL]) if (!existsSync(p)) { console.error(`missing: ${p} — see packages/captcha/README.md`); process.exit(1); }
  py = spawn(PY, [INFER, '--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = [];
  createInterface({ input: py.stdout }).on('line', (l) => pending.shift()?.(l));
  py.on('exit', (c) => { while (pending.length) pending.shift()(`ERR\tsolver exited ${c}`); });
  solveFn = (b64) => Promise.race([
    new Promise((res) => { pending.push(res); py.stdin.write(`b64:${b64}\n`); }),
    new Promise((res) => setTimeout(() => res('ERR\ttimeout'), 25000)),
  ]).then((l) => {
    const [text, conf] = String(l).split('\t');
    if (text === 'ERR') throw new Error(`captcha solver: ${conf}`);
    return { text, conf: +conf };
  });
  return solveFn;
}

let ctx = null, page = null, lastDialog = '';
async function browser() {
  if (page) return page;
  // Headed (the WAF fingerprints headless), own persistent profile — the same one run-anyror-auto uses.
  ctx = await chromium.launchPersistentContext(join(ROOT, arg('profile', '.chrome-profile-anyror-auto')), {
    channel: 'chrome', headless: false, viewport: null,
    args: ['--window-size=1400,1000', '--window-position=0,0', '--no-first-run',
      '--no-default-browser-check', '--disable-session-crashed-bubble'],
  });
  page = ctx.pages()[0] || (await ctx.newPage());
  page.on('dialog', async (d) => { lastDialog = d.message(); await d.dismiss().catch(() => {}); });
  return page;
}
async function shutdown(code) {
  try { py?.stdin.end(); } catch { /* gone */ }
  if (ctx) await ctx.close().catch(() => {});
  process.exit(code);
}

const retryEval = async (fn) => { try { return await fn(); } catch { await page.waitForTimeout(1500); return fn(); } };
const jitter = (ms) => page.waitForTimeout(ms + Math.floor(Math.random() * ms * 0.5));
const isBlocked = () => page.evaluate(
  () => /blocked|fortiweb|attack|denied/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 400)),
).catch(() => false);
const blockedError = () => Object.assign(new Error('WAF block page'), { blocked: true });

/** record type → district → taluka → village. Returns the Gujarati names of the selected places. */
async function cascadeToVillage() {
  await browser();
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1800);
  if (await isBlocked()) throw blockedError();
  await page.selectOption('#ContentPlaceHolder1_drpLandRecord', LAND);
  await page.waitForTimeout(2200);
  await page.selectOption('#ContentPlaceHolder1_ddlDistrict', DIST);
  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlTaluka')?.options.length > 1, { timeout: 30000 });
  await page.selectOption('#ContentPlaceHolder1_ddlTaluka', TAL);
  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlVillage')?.options.length > 1, { timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.selectOption('#ContentPlaceHolder1_ddlVillage', VIL);
  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlSurveyNo')?.options.length > 1, { timeout: 30000 });
  await page.waitForTimeout(1000);
  return retryEval(() => page.evaluate(() => {
    const t = (sel) => (document.querySelector(sel)?.selectedOptions?.[0]?.textContent || '').replace(/~~/g, '').trim();
    return { district: t('#ContentPlaceHolder1_ddlDistrict'), taluka: t('#ContentPlaceHolder1_ddlTaluka'), village: t('#ContentPlaceHolder1_ddlVillage') };
  }));
}

/** Every survey option, value + text verbatim. The placeholder ("પસંદ કરો", value -1/0/'') is dropped. */
const readSurveyOptions = () => retryEval(() => page.$$eval('#ContentPlaceHolder1_ddlSurveyNo option', (os) => os
  .map((o) => ({ value: o.value, raw: o.textContent }))
  .filter((o) => o.value && o.value !== '-1' && o.value !== '0' && !/પસંદ|select/i.test(o.raw))));

// ---------------------------------------------------------------------------- catalogue
async function loadCatalog() {
  if (existsSync(CATALOG) && !flag('refresh-catalog')) return JSON.parse(readFileSync(CATALOG, 'utf8'));
  log(`reading the survey dropdown for ${NAME} (${PID}) from the live cascade…`);
  const names = await cascadeToVillage();
  const opts = await readSurveyOptions();
  if (!opts.length) throw new Error('survey dropdown came back empty');
  const byTok = new Map();
  const options = opts.map((o) => {
    const token = surveyToken(o.raw);
    const dupOf = byTok.get(token);
    if (!dupOf) byTok.set(token, o.raw);
    return { value: o.value, raw: o.raw, token, ...(dupOf !== undefined ? { duplicate_of: dupOf } : {}) };
  });
  const cat = { place_id: PID, district: DIST, taluka: TAL, village: VIL, name: NAME, names,
    source: `${URL} record type ${LAND}, #ContentPlaceHolder1_ddlSurveyNo`, read_at: ts(), count: options.length, options };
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
  await jitter(1500);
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
async function selectSurvey(s) {
  const opts = await readSurveyOptions();
  // By value first, but only if that value still carries the same text; then by exact text; then
  // by token. The site's values have been stable, but a text check costs nothing.
  const o = opts.find((x) => x.value === s.value && x.raw === s.raw)
    || opts.find((x) => x.raw === s.raw)
    || opts.find((x) => surveyToken(x.raw) === s.token);
  if (!o) throw Object.assign(new Error('survey no longer in the dropdown'), { permanent: true });
  await page.selectOption('#ContentPlaceHolder1_ddlSurveyNo', o.value);
  return o;
}

const captchaB64 = () => page.evaluate(() => {
  const img = document.querySelector('#ContentPlaceHolder1_i_captcha_1') || document.querySelector('img[src*="captcha" i]');
  const m = (img?.src || '').match(/^data:image\/\w+;base64,(.+)$/);
  return m ? m[1] : '';
});
/** A fresh captcha WITHOUT a reload — the postback keeps the cascade and the ViewState. */
async function refreshCaptcha() {
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {}),
    page.evaluate(() => { try { __doPostBack('ctl00$ContentPlaceHolder1$lb_refresh_1', ''); } catch (e) { /* not on this page */ } }),
  ]);
  await page.waitForTimeout(1500);
}

/** Up to MAX_CAPTCHA_TRIES solves, one per page state. */
async function solveAndSubmit() {
  const solve = startSolver();
  const tries = [];
  for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
    const b64 = await captchaB64();
    if (!b64) throw new Error('no captcha image on page');
    const { text, conf } = await solve(b64);
    tries.push(`${text}@${conf.toFixed(2)}`);
    log(`    captcha try ${t}: ${text} (conf ${conf.toFixed(3)})`);
    if (DRY) return { ok: false, dry: true, tries };

    lastDialog = '';
    await page.fill('#ContentPlaceHolder1_txtCaptcha_1, input[id*="captcha" i][type="text"]', text);
    await jitter(600);
    // noWaitAfter: the postback can outlast Playwright's click timeout, and a click that "succeeded
    // but timed out waiting for navigation" throws away a real submit.
    await page.click('#ContentPlaceHolder1_btnGo', { noWaitAfter: true, timeout: 20000 });
    await page.waitForURL(/InfoSurveyNoDetail/i, { timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(1500);
    if (/InfoSurveyNoDetail/i.test(page.url())) { log(`    → accepted`); return { ok: true, tries }; }
    log(`    → rejected${lastDialog ? ` ("${lastDialog.split('\n')[0].slice(0, 70)}")` : ''}`);
    if (lastDialog && ANSWER_DIALOG.test(lastDialog)) return { ok: false, answered: lastDialog.replace(/\s+/g, ' ').trim().slice(0, 200), tries };
    if (await isBlocked()) throw blockedError();
    await jitter(2500);
    await refreshCaptcha();
  }
  return { ok: false, tries };
}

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

/** On the detail page: pristine-DOM fields first, then HTML, JSON, and the clean PDF. */
async function capture(s, place) {
  const tok = dirToken(s.token);
  const dir = join(OUT, tok);
  mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(1500);
  const rows = await page.evaluate(() => {
    const g = document.getElementById('ContentPlaceHolder1_gvEntryResult');
    if (!g) return [];
    return Array.from(g.querySelectorAll("a[href*='Select$']")).map((a) => {
      const m = a.getAttribute('href').match(/Select\$(\d+)/);
      return m ? { index: +m[1], number: (a.textContent || '').trim(), red: /color:Red/i.test((a.getAttribute('style') || '').replace(/\s/g, '')) } : null;
    }).filter(Boolean);
  });
  const meta = await page.evaluate(() => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const grab = (re) => (document.body.innerText.match(re) || [, ''])[1]?.trim() || '';
    const grid = (id) => {
      const t = document.getElementById(id);
      if (!t) return [];
      return Array.from(t.rows).slice(1).map((r) => Array.from(r.cells).map((c) => clean(c.innerText))).filter((r) => r.some(Boolean));
    };
    return {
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
  });
  const holders = await page.evaluate(readOwners);
  writeFileSync(join(dir, `anyror_${tok}.html`), await page.content());
  writeFileSync(join(dir, `anyror_${tok}.json`), JSON.stringify({
    survey: s.raw, survey_token: s.token, token: tok, option_value: s.value, place_id: PID, ...place,
    ...meta, khata_no: holders.khatas.map((k) => k.khata_no).filter(Boolean).join(', '),
    owners: holders.owners, khatas: holders.khatas, entry_index: rows, fetched_at: ts(),
  }, null, 1));
  const pdfPath = join(dir, `AnyRoR_${tok}_Integrated.pdf`);
  await applyCleanFormat(page, meta.survey_label || s.raw.replace(/~~/g, '').trim(), place);
  await page.waitForTimeout(400);
  await page.pdf({ path: pdfPath, ...PDF_OPTS });
  return { dir, entries: rows.length, deeds: meta.deeds.length, owners: holders.owners.length, area: meta.total_area };
}

// ---------------------------------------------------------------------------- main
let exitCode = 0;
try {
  const cat = await loadCatalog();
  const place = {
    district: arg('district-name', KNOWN[DIST] || cat.names?.district || DIST),
    taluka: arg('taluka-name', KNOWN[`${DIST}/${TAL}`] || cat.names?.taluka || TAL),
    village: NAME,
  };

  // State: one entry per distinct token, in catalogue order. New options (a re-read catalogue)
  // are added as pending; nothing already recorded is overwritten.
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
  log(`this session: ${targets.length} survey(s)${FROM ? ` from position ${FROM}` : ''}${DRY ? '   [DRY RUN — cascade + solve, never submit]' : ''}`);
  if (!targets.length) { log('nothing pending.'); await shutdown(0); }

  let consecutiveErrors = 0;
  for (let i = 0; i < targets.length; i++) {
    const s = targets[i];
    const rec = st.surveys[s.token];
    const t0 = Date.now();
    log(`\n[${i + 1}/${targets.length}] ${s.raw.replace(/~~/g, '').trim()}  (${s.token})`);
    try {
      await browser();
      if (await isBlocked()) throw blockedError();
      await cascadeToVillage();
      await selectSurvey(s);
      await jitter(1500);
      const r = await solveAndSubmit();
      if (r.dry) { surveyLog(s, 'dry', Date.now() - t0, `solve ${r.tries.join(',')}`); consecutiveErrors = 0; }
      else if (r.ok) {
        const c = await capture(s, place);
        Object.assign(rec, { status: 'done', via: 'fetch', at: ts(), elapsed_s: +((Date.now() - t0) / 1000).toFixed(1) });
        delete rec.why; delete rec.permanent;
        surveyLog(s, 'done', Date.now() - t0, `captcha ${r.tries.join(',')} entries=${c.entries} deeds=${c.deeds} owners=${c.owners}`);
        log(`  saved → output/${dirToken(s.token)}/  (entries ${c.entries}, deeds ${c.deeds}, owners ${c.owners}, area ${c.area || '—'})`);
        consecutiveErrors = 0;
      } else if (r.answered) {
        // The site answered about the record itself (e.g. no such record) — a fact, not a failure to ask.
        Object.assign(rec, { status: 'failed', permanent: true, why: `site answered: ${r.answered}`, at: ts(), sessions: (rec.sessions || 0) + 1 });
        surveyLog(s, 'answered', Date.now() - t0, r.answered);
        consecutiveErrors = 0;
      } else {
        Object.assign(rec, { status: 'failed', why: `captcha rejected ${MAX_CAPTCHA_TRIES}×`, at: ts(), sessions: (rec.sessions || 0) + 1 });
        surveyLog(s, 'failed', Date.now() - t0, `captcha ${r.tries.join(',')}`);
        consecutiveErrors++;
      }
    } catch (e) {
      const blocked = e.blocked || (page && await isBlocked());
      if (blocked) {
        // Leave the survey pending: we never got an answer for it.
        surveyLog(s, 'waf-block', Date.now() - t0, 'session aborted');
        log('WAF BLOCK — stopping the session. Do not retry; wait it out.');
        exitCode = 3;
        break;
      }
      log(`  ERROR: ${e.message.split('\n')[0]}`);
      if (!DRY) Object.assign(rec, { status: 'failed', why: e.message.split('\n')[0].slice(0, 200), at: ts(),
        sessions: (rec.sessions || 0) + 1, ...(e.permanent ? { permanent: true } : {}) });
      surveyLog(s, DRY ? 'dry-error' : 'error', Date.now() - t0, e.message.split('\n')[0].slice(0, 200));
      if (++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        log(`${consecutiveErrors} consecutive errors — ending the session (exit 4).`);
        exitCode = 4;
        break;
      }
    } finally {
      if (!DRY) saveState(st);
    }
    if (i < targets.length - 1) await page.waitForTimeout(8000 + Math.floor(Math.random() * 6000));   // 8–14 s, a polite visitor
  }
  const end = summarize(st);
  log(`\nsession over: done ${end.done}, skipped ${end.skipped}, failed ${end.failed} (${end.failed_retryable} will be retried), remaining ${end.remaining}`);
} catch (e) {
  if (e.blocked || (page && await isBlocked())) { log('WAF BLOCK — stopping. Do not retry; wait it out.'); exitCode = 3; }
  else { console.error(e.stack || e.message); exitCode = 1; }
}
await shutdown(exitCode);
