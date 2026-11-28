// Full-village iRCMS scrape — NO human captcha. Loops every survey of one village:
// cascade → auto-solve SVG captcha → direct search → scrape cases (case PDFs + order PDFs +
// JSON/CSV via the proven packages/core/scrape.mjs machinery) → next.
// Resumable; gentle jittered pacing; WAF-aware (aborts on a block page with exit code 3).
//
// The survey list is the site's own ViewSurveyList dropdown for the chosen village, cached
// at data/catalog/village-surveys/ircms-<Village>.json (delete it to re-read the dropdown).
//
//   node packages/captcha/runners/run-village-ircms.mjs                        # Bharoda (legacy layout)
//   node packages/captcha/runners/run-village-ircms.mjs --district=ANAND --taluka=Umreth --village=Bhalej
//   ... --only=174/p1      # one survey (smoke test)
//   ... --from=400         # start at index 400
//
// Explicit --village: state output/_village-state/ircms-<Village>.json, log
// output/village-ircms-<Village>.log, cases under oldoutput/corpus/<District>/<Taluka>/<Village>/<Token>/.
// No --village: the original Bharoda behaviour (survey-catalog.json, shared output/_state.json).
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureOut, isDone, markSurvey, configureStore } from '../../core/store.mjs';
import { extractCaseList, openDetailByKey, processCases } from '../../core/scrape.mjs';
import { normalizeSurvey } from '../../core/normalize.mjs';
import { searchWithAutoCaptcha } from '../solvers/ircms.mjs';
import { REPO } from '../../core/repo-root.mjs';
import { classifyNetError, isHardDrop, hasInternet } from './net-check.mjs';

process.on('unhandledRejection', (err) => {
  if (/Page\.handleJavaScriptDialog/.test(String(err?.message || err))) return;
  console.error(err);
  process.exit(1);
});

const PAGE_URL = 'https://ircms.gujarat.gov.in/ViewSurveyList';
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=');
const only = arg('only');
const from = +(arg('from') || 0);
const maxPending = Math.max(0, +(arg('max') || 0) || 0);
const [jitMin, jitMax] = (() => {
  const m = String(arg('jitter') || process.env.IRCMS_JITTER || '500-1000').match(/^(\d+)-(\d+)$/);
  return m ? [+m[1], Math.max(+m[1], +m[2])] : [500, 1000];
})();
const CDP_URL = arg('cdp') || process.env.IRCMS_CDP_URL || '';
const legacy = !arg('village');
const want = { district: arg('district') || 'ANAND', taluka: arg('taluka') || 'Umreth', village: arg('village') || 'Bharoda' };
const VILLAGE = want.village;
const STATE_TAG = arg('state-name') || VILLAGE;

if (!legacy) {
  // Per-village log: tee everything console.log prints into output/village-ircms-<STATE_TAG>.log.
  mkdirSync(REPO + '/output', { recursive: true });
  const LOG = `${REPO}/output/village-ircms-${STATE_TAG}.log`;
  const orig = console.log.bind(console);
  console.log = (...a) => { const line = a.join(' '); orig(line); appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); };
}

if (legacy) ensureOut();

// Headed — iRCMS serves a FortiWeb block page to headless Chrome.
// --cdp=<url> shares a headed Chrome via an isolated BrowserContext; otherwise launches own Chrome.
let cdpBrowser = null, ctx = null;
if (CDP_URL) {
  cdpBrowser = await chromium.connectOverCDP(CDP_URL);
  ctx = await cdpBrowser.newContext({ viewport: { width: 1280, height: 800 } });
} else {
  ctx = await chromium.launchPersistentContext(resolve(REPO, arg('profile') || '.chrome-profile-ircms'), {
    channel: 'chrome', headless: false, viewport: null,
    args: ['--window-size=1300,900', '--window-position=60,30', '--no-first-run',
      '--no-default-browser-check', '--disable-session-crashed-bubble',
      ...(process.env.IRCMS_CHROME_ARGS || '').split(/\s+/).filter(Boolean)],
  });
}
const page = ctx.pages()[0] || (await ctx.newPage());

async function closeBrowser() {
  await ctx.close().catch(() => {});
  if (cdpBrowser) await cdpBrowser.close().catch(() => {});
}
const pauseBetween = (minMs, maxMs) => page.waitForTimeout(minMs + Math.floor(Math.random() * Math.max(1, maxMs - minMs + 1)));
const isBlocked = () => page.evaluate(() => /blocked|fortiweb|attack|denied/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 500))).catch(() => false);
async function abortBlocked() {
  console.log('WAF BLOCK — aborting (exit 3); re-run later to resume.');
  await closeBrowser();
  process.exit(3);
}

// Pick the dropdown option whose text matches `name` (case-insensitive). Options read
// "ANAND : આણંદ", so either the English half or the whole text matches.
async function pickOption(sel, name) {
  const opts = await page.evaluate((sel) => Array.from(document.querySelector(sel).options).map((o) => ({ value: o.value, text: o.text.trim() })), sel);
  const n = name.trim().toLowerCase();
  const hit = opts.find((o) => o.text.toLowerCase() === n || o.text.split(':')[0].trim().toLowerCase() === n);
  if (!hit) { console.log(`no ${sel} option "${name}"; have: ${opts.map((o) => o.text).join(', ')}`); await closeBrowser(); process.exit(2); }
  await page.selectOption(sel, hit.value);
  return hit;
}

// Walk district → taluka → village on a fresh page; returns codes + the survey <option>s.
async function walkGeo(w) {
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('input[name="_token"]', { state: 'attached', timeout: 30000 });
  const d = await pickOption('#sel_district', w.district);
  await page.waitForFunction(() => document.querySelector('#sel_taluka')?.options.length > 1, { timeout: 20000 });
  const t = await pickOption('#sel_taluka', w.taluka);
  await page.waitForFunction(() => document.querySelector('#sel_village')?.options.length > 1, { timeout: 20000 });
  const v = await pickOption('#sel_village', w.village);
  await page.waitForFunction(() => document.querySelector('#sel_survey_no')?.options.length > 1, { timeout: 25000 });
  return { codes: { district: d.value, taluka: t.value, village: v.value }, names: { district: d.text, taluka: t.text, village: v.text } };
}

// ---- survey list ----
let codes, catalog, corpusDir;
if (legacy) {
  codes = { district: '15', taluka: '03', village: '029' };
  catalog = JSON.parse(readFileSync(REPO + '/data/catalog/survey-catalog.json', 'utf8'));
} else {
  const CAT = `${REPO}/data/catalog/village-surveys/ircms-${STATE_TAG}.json`;
  if (existsSync(CAT)) {
    catalog = JSON.parse(readFileSync(CAT, 'utf8'));
    codes = catalog.codes;
  } else {
    let g;
    try {
      g = await walkGeo(want);
    } catch (e) {
      if (classifyNetError(e.message) === 'offline' || !(await hasInternet())) {
        console.log('Network offline during startup — exiting (exit 4).');
        await closeBrowser();
        process.exit(4);
      }
      throw e;
    }
    if (await isBlocked()) await abortBlocked();
    const opts = await page.evaluate(() => Array.from(document.querySelector('#sel_survey_no').options).map((o) => ({ value: o.value, text: o.text })));
    const seen = new Set();
    const rows = [];
    for (const o of opts) {
      if (o.value === '-1' || /select/i.test(o.text)) continue;
      const normalized = normalizeSurvey(o.text);
      if (!normalized || seen.has(normalized)) continue; // first option wins, as buildCatalog does
      seen.add(normalized);
      rows.push({ normalized, value: o.value, display: o.text.trim() });
    }
    catalog = { village: g.names.village, district: g.names.district, taluka: g.names.taluka, codes: g.codes, count: rows.length, rows };
    mkdirSync(`${REPO}/data/catalog/village-surveys`, { recursive: true });
    writeFileSync(CAT, JSON.stringify(catalog, null, 2));
    console.log(`cached ${rows.length} surveys (${opts.length - 1} dropdown options) -> ${CAT}`);
    codes = g.codes;
  }
  // Dropdown text is "ANAND : આણંદ"; folders use the English half, title-cased (Anand/Umreth/Bhalej).
  const seg = (s) => s.split(':')[0].trim().replace(/[^A-Za-z0-9]+/g, '_');
  const title = (s) => seg(s).charAt(0).toUpperCase() + seg(s).slice(1).toLowerCase();
  corpusDir = `${REPO}/oldoutput/corpus/${title(catalog.district)}/${title(catalog.taluka)}/${title(catalog.village)}`;
  configureStore({
    out: corpusDir,
    state: `${REPO}/output/_village-state/ircms-${STATE_TAG}.json`,
    index: `${REPO}/output/_village-state/ircms-${STATE_TAG}.index.csv`,
  });
  ensureOut();
  console.log(`corpus: ${corpusDir}`);
}

const pendingRows = only
  ? catalog.rows.filter((r) => r.normalized === only)
  : catalog.rows.slice(from).filter((r) => !isDone(r.normalized));
const targets = maxPending > 0 && !only ? pendingRows.slice(0, maxPending) : pendingRows;
if (only && !targets.length) { console.log('no targets (bad --only?)'); await closeBrowser(); process.exit(1); }
console.log(`${targets.length} pending surveys to process (${catalog.count} in village ${STATE_TAG})`);

async function ensureGeo() {
  const ok = await page.evaluate((v) =>
    document.querySelector('#sel_village')?.value === v && document.querySelector('#sel_survey_no')?.options.length > 1
  , codes.village).catch(() => false);
  if (ok) return;
  await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  if (await isBlocked()) await abortBlocked();
  await page.waitForSelector('input[name="_token"]', { state: 'attached', timeout: 30000 });
  await page.selectOption('#sel_district', codes.district);
  await page.waitForFunction(() => document.querySelector('#sel_taluka')?.options.length > 1, { timeout: 20000 });
  await page.selectOption('#sel_taluka', codes.taluka);
  await page.waitForFunction(() => document.querySelector('#sel_village')?.options.length > 1, { timeout: 20000 });
  await page.selectOption('#sel_village', codes.village);
  await page.waitForFunction(() => document.querySelector('#sel_survey_no')?.options.length > 1, { timeout: 25000 });
}

let consecutiveErrors = 0, consecutiveDrops = 0, consecutiveOffline = 0, remainingAllDone = true;
for (let i = 0; i < targets.length; i++) {
  const key = targets[i].normalized;
  const tag = `[${i + 1}/${targets.length}] ${key}`;
  if (isDone(key)) { console.log(`${tag} done — skip`); continue; }
  if (await isBlocked()) await abortBlocked();

  let hadCases = false;
  try {
    await ensureGeo();
    await page.selectOption('#sel_survey_no', targets[i].value);
    await page.evaluate(() => { const tb = document.querySelector('#surveylist_table tbody'); if (tb) tb.innerHTML = ''; });

    const outcome = await searchWithAutoCaptcha(page);
    if (outcome.kind === 'blocked') {
      await abortBlocked();
    } else if (outcome.kind === 'conn_drop') {
      console.log(`${tag} CONN DROP: ${outcome.err}`);
      try {
        await page.goto(PAGE_URL, { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (await isBlocked()) await abortBlocked();
        consecutiveDrops = 0;
        if (++consecutiveErrors >= 5) { console.log('5 consecutive errors — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
      } catch (ge) {
        const online = await hasInternet();
        if (!online || classifyNetError(ge.message) === 'offline') {
          consecutiveDrops = 0;
          console.log(`${tag} OFFLINE on probe: ${ge.message.split('\n')[0]}`);
          if (++consecutiveOffline >= 2 && !online) { console.log('Network offline — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
          if (++consecutiveErrors >= 5) { console.log('5 consecutive offline errors — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
        } else if (isHardDrop(ge.message)) {
          consecutiveOffline = 0;
          if (++consecutiveDrops >= 2) {
            console.log('Repeated connection drops on fetch + probe — treating as WAF block (exit 3).');
            await abortBlocked();
          }
        } else {
          consecutiveDrops = 0; consecutiveOffline = 0;
          if (++consecutiveErrors >= 5) { console.log('5 consecutive probe errors — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
        }
      }
      remainingAllDone = false;
      continue;
    } else if (outcome.kind === 'rows') {
      hadCases = true;
      consecutiveDrops = 0; consecutiveOffline = 0;
      console.log(`${tag} ${outcome.rows} cases — scraping…`);
      // Open details by KEY (form submit → new tab), not row clicks: the rebuilt
      // table's click can stall under Playwright; the key path never touches the UI.
      const cases = outcome.cases || (await extractCaseList(page));
      const res = await processCases(ctx, page, key, cases, (c) => openDetailByKey(ctx, page, c), (m) => console.log(m), { village: VILLAGE });
      if (res.error) { remainingAllDone = false; consecutiveErrors++; }
      else consecutiveErrors = 0;
    } else if (outcome.kind === 'norecord' && outcome.msg === 'bad response') {
      // Non-JSON reply to the search POST: the WAF's block page, not "no cases". Never mark done.
      await abortBlocked();
    } else if (outcome.kind === 'norecord') {
      consecutiveDrops = 0; consecutiveOffline = 0; consecutiveErrors = 0;
      console.log(`${tag} no cases`);
      markSurvey(key, { status: 'done', case_count: 0, orders: 0, note: 'no_cases', finished_at: new Date().toISOString() });
    } else {
      consecutiveDrops = 0; consecutiveOffline = 0; remainingAllDone = false;
      console.log(`${tag} ERROR: ${outcome.err}`);
      markSurvey(key, { status: 'error', error: outcome.err });
      if (++consecutiveErrors >= 5) { console.log('5 consecutive errors — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
    }
  } catch (e) {
    if (await isBlocked()) await abortBlocked();
    remainingAllDone = false;
    if (classifyNetError(e.message) === 'offline' || !(await hasInternet())) {
      consecutiveDrops = 0;
      console.log(`${tag} OFFLINE: ${e.message.split('\n')[0]}`);
      if ((++consecutiveOffline >= 2 && !(await hasInternet())) || ++consecutiveErrors >= 5) {
        console.log('Network offline — ending session (exit 4).');
        await closeBrowser();
        process.exit(4);
      }
      await page.waitForTimeout(3000);
    } else {
      consecutiveDrops = 0; consecutiveOffline = 0;
      console.log(`${tag} EXCEPTION: ${e.message.split('\n')[0]}`);
      markSurvey(key, { status: 'error', error: e.message.split('\n')[0] });
      if (++consecutiveErrors >= 5) { console.log('5 consecutive errors — ending session (exit 4).'); await closeBrowser(); process.exit(4); }
      await page.waitForTimeout(3000);
    }
  }
  if (i < targets.length - 1) await pauseBetween(hadCases ? 900 : jitMin, hadCases ? 1500 : jitMax);
}
const allDoneNow = only ? remainingAllDone : catalog.rows.slice(from).every((r) => isDone(r.normalized));
console.log(allDoneNow ? 'VILLAGE RUNNER DONE' : 'SESSION COMPLETE (more surveys remain)');
await closeBrowser();
