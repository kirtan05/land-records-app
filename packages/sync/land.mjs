// land.mjs — the whole laptop, in one file.
//
// This replaces every runner that used to live in packages/anyror/, packages/captcha/runners/
// and packages/legacy/ircms/. There is one database, one blob store, one pacing policy and one
// place where a survey turns into rows. Nothing here reads `oldoutput/` — the old scrape dump is
// dead, and the corpus is re-fetched from dad's survey list (his phone's handover export).
//
//   node packages/sync/land.mjs init                       create/migrate the DB (same 16 tables)
//   node packages/sync/land.mjs import <handover.ndjson>    load dad's surveys + rows
//   node packages/sync/land.mjs add <survey> [--village=]   add one survey by hand
//   node packages/sync/land.mjs fetch [--limit=N] [--dry]   fetch everything missing, WAF-paced
//   node packages/sync/land.mjs push                        upload new blobs + one batch to R2
//   node packages/sync/land.mjs watch                       claim → fetch → push → done, looping
//   node packages/sync/land.mjs status                      what the DB holds, and what is missing
//
// The three rules this file exists to keep:
//
//   1. ONE SCHEMA. Tables are created by packages/core/sync-db.mjs `createTables` — the exact
//      16 tables the phone's Room database has (data/sync/SyncSchema.kt is the same list, in the
//      same order). No table, column or index is ever defined here. A laptop-only column would
//      silently break "the new DB matches the phone DB, the Cloudflare DB, everything".
//   2. ONE IDENTITY. Every uid comes from packages/core/identity.mjs. Nothing that varies between
//      two scrapes may enter one — no timestamps, file paths, DOM ordinals, sr_no, case_index or
//      VF-7/12 selectIndex. Those are payload columns. Survey numbers are never stripped:
//      surveyToken() transliterates Gujarati suffixes (845/અ → 845_A) and keeps + and -.
//   3. ONE POLITENESS POLICY. AnyRoR has a WAF that IP-blocks bursts. Headed Chrome with a
//      persistent profile, one gentle page load per survey, jittered 8–12 s between surveys, and
//      an abort — not a retry — on the first block page. Every sleep below is copied from
//      packages/captcha/runners/run-anyror-auto.mjs, which is the authority (CLAUDE.md).
//
// USER-AUTHORED DATA IS NEVER WRITTEN HERE. `mark` and `survey_link` hold decisions dad made,
// which cannot be recovered by re-fetching. This file never writes a `mark` row at all, and the
// only `survey_link` rows it writes are state='candidate' proposals from the VF-7/12 old-scanned
// numbers (§2 of the unified-db spec) — every scraper write goes through `writeRows`, which passes
// `fromScraper: true`, and the merge engine refuses a candidate that would overrule a curated
// state. Deletions are tombstones (deleted=1), never physical: a physical delete resurrects on
// the next merge because the other database still holds the row.
//
// Needs: node ≥ 22 (node:sqlite), playwright-core, a headed Chrome (run under DISPLAY=:1 on a
// headless box), the CNN captcha solver in packages/captcha/ (venv + .onnx — see `preflight`),
// and poppler's `pdftotext` for the VF-7/12 placeholder weed (fail-open if absent).

import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';

import * as DB from '../core/sync-db.mjs';
import { SYNC_TABLES } from '../core/sync-schema.mjs';
import { nextUpdatedAt } from '../core/merge.mjs';
import {
  surveyToken, placeId, isProvisionalPlace, uid, blobUid,
  recordSetUid, caseUid, orderUid, vfScanUid, entryUid, deedUid, deedPartyUid, deedLinkUid,
} from '../core/identity.mjs';
import { rank, linkRow } from '../core/old-survey-match.mjs';

// ---------------------------------------------------------------------------
// Paths and constants
// ---------------------------------------------------------------------------

// Resolved here rather than through packages/core/repo-root.mjs: since the 2026-08-23 monorepo
// restructure that module resolves `packages/core/..` = `packages/`, one level short of the repo,
// which is why every path built on it (output/, the venv, the model) points at a directory that
// does not exist. Fixing it is a separate change; this file must not depend on the bug either way.
const ROOT = process.env.IRMSC_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const DB_PATH = process.env.LAND_DB || join(ROOT, 'land.db');
const BLOBS = join(ROOT, 'blobs');
const STATE_PATH = join(ROOT, '.land-state.json');

const API = process.env.LAND_API || 'https://kirtanjain.com';
// The R2 batch key namespace is db/<device>/<lamport>.ndjson.gz — <device> is ours to choose and
// must match /[A-Za-z0-9_-]+/. It also lands in `origin` on every row this machine writes.
const DEVICE = process.env.LAND_DEVICE || 'laptop';
const SECRETS = process.env.LAND_SECRETS || join(homedir(), 'Desktop/projects/land-worker-secrets.txt');

const ANYROR_URL = 'https://anyror.gujarat.gov.in/LandRecordRural.aspx/1000';
const IRCMS_URL = 'https://ircms.gujarat.gov.in/ViewSurveyList';

// AnyRoR record types, as the site's own dropdown values.
const TYPE_INTEGRATED = '8';   // Integrated Survey Details — also serves deeds and the નોંધ index
const TYPE_VF6 = '6';          // Old scanned VF-6, keyed by village + entry number (no survey)
const TYPE_VF712 = '11';       // Old scanned VF-7/12

// The completeness axis. These four strings are `record_set.record_type` and are the app's
// RecordType enum names (data/model/RecordType.kt) — they must stay spelled exactly like this or
// the phone's stamp strip (I · V · D · C) reads a survey it holds as missing.
const RECORD_TYPES = ['INTEGRATED', 'VF712', 'DEEDS', 'IRCMS'];

const MAX_CAPTCHA_TRIES = 3;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const CMD = argv[0] || 'status';
const POSITIONAL = argv.slice(1).filter((a) => !a.startsWith('--'));
const arg = (k, d) => { const v = argv.find((a) => a.startsWith(`--${k}=`)); return v ? v.slice(k.length + 3) : d; };
const flag = (k) => argv.includes(`--${k}`);
const DRY = flag('dry');

const log = (...a) => console.log(...a);
const die = (msg) => { console.error(`land: ${msg}`); process.exit(1); };

// ---------------------------------------------------------------------------
// Local state: the lamport counter, the push watermark, the VF-6 answer cache
// ---------------------------------------------------------------------------

/**
 * `lamport` is a per-device monotonic counter, NEVER a wall clock — the laptop's and the phone's
 * clocks disagree and the batch ordering has to survive that. It is bumped and persisted BEFORE
 * an upload, so a crash mid-push can never reuse a key and overwrite a batch already in R2.
 *
 * `watermark` is the highest `updated_at` already pushed; the next batch exports everything above
 * it. It is deliberately not derived from a clock either.
 */
function readState() {
  const base = { device: DEVICE, lamport: 0, watermark: 0, vf6: {} };
  if (!existsSync(STATE_PATH)) return base;
  try { return { ...base, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; }
  catch { return base; }
}
function writeState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 1)); }

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

function openDb() {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  return DB.open(DB_PATH);          // WAL + createTables — the SAME 16 tables as the phone
}

/**
 * Stamp and merge a batch of rows for one table.
 *
 * Two things this does that a naive call would not:
 *   - `updated_at` is computed ONCE per batch and passed in. `DB.stamp` otherwise calls
 *     `maxUpdatedAt`, which is 16 `MAX()` queries per row — 160k queries to stamp 10k rows.
 *   - `fromScraper: true` on every fetch write. That is what makes it structurally impossible for
 *     a scrape to clobber a `mark`, or for an auto-matched survey_link candidate to overrule a
 *     state dad already curated. Import of another device's export passes it as false.
 */
function writeRows(db, table, rows, { fromScraper = true, origin = DEVICE } = {}) {
  if (!rows?.length) return { insert: 0, update: 0, noop: 0, keep_local: 0, rejected: 0 };
  const at = nextUpdatedAt(Date.now(), DB.maxUpdatedAt(db));
  const stamped = rows.map((r) => DB.stamp(db, table, { ...r, updated_at: at }, origin));
  return DB.merge(db, table, stamped, { fromScraper });
}

const count = (db, sql, ...p) => Number(db.prepare(sql).get(...p)?.n ?? 0);

/** `gj:15:03:029` → the three cascade codes. Provisional (`gj?:`) ids have none. */
function parsePlaceId(pid) {
  const m = /^gj:(\d{2}):(\d{2}):(\d{3})$/.exec(String(pid || ''));
  return m ? { district: m[1], taluka: m[2], village: m[3] } : null;
}

/** "gu" for any string carrying a Gujarati codepoint, else "en" — same test as SyncParents.kt. */
const scriptOf = (s) => (/[઀-૿]/.test(String(s || '')) ? 'gu' : 'en');

/**
 * The place_name uid part list is ('pn', place_id, level, script, name) — copied from the app's
 * SyncParents.placeNameRows so a name written here and the same name written on the phone are ONE
 * row. `source` must match it too ("legacy:$level"): it sits INSIDE the content hash while the
 * uid is identical on both sides, so any other value means the laptop and the phone rewrite the
 * same row in turn, forever.
 */
const placeNameRow = (pid, level, name) => ({
  uid: uid('pn', pid, level, scriptOf(name), name),
  place_id: pid, script: scriptOf(name), source: `legacy:${level}`, name,
});

// ---------------------------------------------------------------------------
// Blob store — content-addressed, mirrors the app's BlobStore.kt layout exactly
// ---------------------------------------------------------------------------

const blobPath = (sha) => join(BLOBS, sha.slice(0, 2), sha);

/**
 * Put bytes in the store and return the `blob` row for them.
 *
 * Layout is `blobs/<first2hex>/<full-sha256>`, the same as the phone's
 * files/blobs/<aa>/<sha>, so a restore maps 1:1 and an R2 key is just `blobs/<uid>`.
 * Written to `<sha>.part` then renamed: a torn write can never be mistaken for the real bytes.
 * Nothing is ever deleted — a re-fetch tombstones the LINKS, never the bytes, because another
 * row (or another device) may still name the same sha.
 */
function putBlob(bytes, mime) {
  const sha = blobUid(bytes);
  const p = blobPath(sha);
  if (!existsSync(p)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p + '.part', bytes);
    renameSync(p + '.part', p);
  }
  return { uid: sha, size: bytes.length, mime };
}

/** Sniff, never assume: AnyRoR's handler is called …oldImage but serves PNG as often as JPEG. */
const imageMime = (buf) => (buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : 'image/jpeg');

// ---------------------------------------------------------------------------
// The Worker (kirtanjain.com/land/*)
// ---------------------------------------------------------------------------

let TOKEN = null;
/**
 * The bearer token comes from $LAND_TOKEN, else DEVICE_TOKEN_LAPTOP in
 * ~/Desktop/projects/land-worker-secrets.txt. It is never hardcoded, never logged, and never
 * written into the DB or a batch.
 */
function tokenSoft() {
  if (TOKEN) return TOKEN;
  if (process.env.LAND_TOKEN) return (TOKEN = process.env.LAND_TOKEN.trim());
  if (existsSync(SECRETS)) {
    const m = /^DEVICE_TOKEN_LAPTOP=(.+)$/m.exec(readFileSync(SECRETS, 'utf8'));
    if (m) return (TOKEN = m[1].trim());
  }
  return null;
}
const token = () => tokenSoft() || die(`no device token — set $LAND_TOKEN or put DEVICE_TOKEN_LAPTOP in ${SECRETS}`);

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return { status: 204, body: null };
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* an HTML error page — keep the text */ }
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${parsed?.error ?? text.slice(0, 200)}`);
  return { status: res.status, body: parsed };
}

/**
 * Every key R2 holds, from the D1 object table.
 *
 * NEVER call R2 LIST — it is a Class A op and the only cost in the design that would scale with
 * sync frequency rather than with new data. The manifest exists precisely to replace it. Paging
 * the whole thing is a handful of requests at this corpus size, and always-correct beats a cached
 * key set that can silently drift from the bucket.
 */
async function remoteKeys() {
  const keys = new Set();
  let cursor = 0;
  for (;;) {
    const { body } = await api(`/land/manifest?since=${cursor}&limit=1000`);
    if (!body?.objects?.length) break;
    for (const o of body.objects) keys.add(o.key);
    const next = Number(body.cursor);
    if (!(next > cursor)) break;   // a non-advancing cursor would spin forever
    cursor = next;
  }
  return keys;
}

/** Presign, PUT the bytes straight to R2 (bulk bytes never flow through the Worker), register. */
async function putObject(key, bytes, entry) {
  const { body } = await api('/land/presign', { method: 'POST', body: { key, method: 'PUT' } });
  const put = await fetch(body.url, { method: 'PUT', body: bytes });
  if (!put.ok) throw new Error(`R2 PUT ${key} → ${put.status}`);
  await api('/land/objects', { method: 'POST', body: { key, ...entry } });
}

// ---------------------------------------------------------------------------
// CAPTCHA solver — one long-lived python process for the whole run
// ---------------------------------------------------------------------------

const PY = join(ROOT, 'packages/captcha/.venv/bin/python');
const INFER = join(ROOT, 'packages/captcha/pipeline/infer.py');
const MODEL = join(ROOT, 'packages/captcha/model/anyror_cnn_real.onnx');

let solver = null;

/**
 * Fail loudly and early on a missing solver.
 *
 * The .onnx is gitignored (it is 3 MB of trained weights, rebuildable only from the uncommitted
 * sample set), so a fresh clone does not have it. Without this check the python process dies on
 * startup having written nothing to stdout, and the node side — a positional FIFO — simply never
 * resolves. A silent hang is the worst possible failure for an unattended `watch`.
 */
function preflight() {
  for (const [what, p] of [['captcha venv python', PY], ['the solver', INFER], ['the CNN model', MODEL]]) {
    if (!existsSync(p)) die(`${what} is missing: ${p}\n  see packages/captcha/README.md — the model is not in git`);
  }
}

function startSolver() {
  if (solver) return solver;
  preflight();
  const py = spawn(PY, [INFER, '--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = [];
  // The server answers strictly in order, one line in / one line out, so a positional FIFO is
  // correct. NEVER write a blank line: it produces no output line and desynchronises the queue
  // for the rest of the run.
  createInterface({ input: py.stdout }).on('line', (l) => pending.shift()?.(l));
  const bail = (why) => { while (pending.length) pending.shift()(`ERR\t${why}`); };
  py.on('error', (e) => bail(`solver failed to start: ${e.message}`));
  py.on('exit', (c) => { if (c !== 0) bail(`solver exited ${c}`); });

  solver = {
    /** b64 of the captcha PNG → {text, conf}. `conf` is telemetry only — see solveAndSubmit. */
    solve: (b64) => Promise.race([
      new Promise((res) => { pending.push(res); py.stdin.write(`b64:${b64}\n`); }),
      new Promise((res) => setTimeout(() => res('ERR\ttimeout'), 25000)),
    ]).then((l) => {
      const [text, conf] = String(l).split('\t');
      if (text === 'ERR') throw new Error(`captcha solver: ${conf}`);
      return { text, conf: Number(conf) };
    }),
    stop: () => { try { py.stdin.end(); } catch { /* already gone */ } },
  };
  return solver;
}

// ---------------------------------------------------------------------------
// Browsers — headed, persistent profile, one context per site
// ---------------------------------------------------------------------------

// Jitter is +0–50%, never ±: the point is that two consecutive requests are never the same
// distance apart, and never SHORTER than the floor. `jitter(8000)` is 8–12 s.
const jitterMs = (ms) => ms + Math.floor(Math.random() * ms * 0.5);
const jitterOf = (page) => (ms) => page.waitForTimeout(jitterMs(ms));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitterSleep = (ms) => sleep(jitterMs(ms));

/** A WAF interstitial answers 200 and parses as an empty page — probe it, never infer from silence. */
const isBlockedOn = (page) => page.evaluate(
  () => /blocked|fortiweb|attack|denied/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 400)),
).catch(() => false);

const blockedError = () => Object.assign(new Error('WAF block page'), { blocked: true });

async function launch(profile, size) {
  // Headed with a persistent profile: headless Chrome is fingerprinted and served a block page by
  // both sites. Own profile dir per site — a persistent context cannot share one with another
  // Chrome that is already holding it.
  const ctx = await chromium.launchPersistentContext(join(ROOT, profile), {
    channel: 'chrome', headless: false, viewport: null,
    args: [`--window-size=${size}`, '--window-position=0,0', '--no-first-run',
      '--no-default-browser-check', '--disable-session-crashed-bubble'],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  return { ctx, page };
}

let anyror = null;
async function anyrorBrowser() {
  if (anyror) return anyror;
  const { ctx, page } = await launch(arg('profile', '.chrome-profile-anyror-auto'), '1400,1000');
  // A wrong captcha comes back as a JS alert. Playwright auto-dismisses dialogs, which would throw
  // the text away — and the text is how we tell "wrong code" from "there is no such record".
  const state = { ctx, page, lastDialog: '', pdfCaptures: [], jitter: jitterOf(page) };
  page.on('dialog', async (d) => { state.lastDialog = d.message(); await d.dismiss().catch(() => {}); });
  // The VF-7/12 "View PDF" navigation is captured here rather than downloaded: Chrome's built-in
  // PDF viewer otherwise eats the response body. Installed on the CONTEXT so it fires for popups.
  await ctx.route(/PDFView1\.aspx/i, async (route) => {
    try {
      const resp = await route.fetch({ timeout: 60000 });
      const body = await resp.body();
      state.pdfCaptures.push({ body, cd: resp.headers()['content-disposition'] || '' });
      await route.fulfill({ response: resp, body });
    } catch (e) {
      state.pdfCaptures.push({ err: e.message });
      try { await route.abort(); } catch { /* the route is already gone */ }
    }
  });
  return (anyror = state);
}

let ircms = null;
async function ircmsBrowser() {
  if (ircms) return ircms;
  const { ctx, page } = await launch('.chrome-profile-ircms', '1300,900');
  return (ircms = { ctx, page, jitter: jitterOf(page) });
}

async function shutdown() {
  solver?.stop();
  if (anyror) await anyror.ctx.close().catch(() => {});
  if (ircms) await ircms.ctx.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// Matching a survey against a site dropdown
// ---------------------------------------------------------------------------

/**
 * Finding our survey among the site's Gujarati option texts is a TWO-TIER match, and the tiers
 * exist for different reasons.
 *
 * Tier 1 is surveyToken() itself — the one canonical tokenizer, applied to both sides, so the
 * Gujarati digits, પૈકી→p and separator rules are identical. An exact token match is an identity
 * match and always wins.
 *
 * Tier 2 fuses the paiki underscore, because the site writes the same parcel both ways: "222/3p૧"
 * in the dropdown against "222/3/p1" in dad's data, which surveyToken correctly keeps distinct
 * ("222_3P1" vs "222_3_P1"). Measured over the 15,293 real dropdown strings in
 * assets/surveys, this loose key covers more than one identity token in exactly 4 cases, and all
 * four are one parcel spelled twice inside one village (1203_P_P1 / 1203_PP1). Trying tier 1 first
 * means those four can still never select the wrong parcel.
 *
 * The loosening is NEVER applied to identity. A uid always uses surveyToken() untouched; fusing
 * there is precisely the bug that put eight different Bharoda parcels on one token.
 */
const looseKey = (t) => t.replace(/_P(?=[0-9]|$)/g, 'P');
const dropdownKeys = (raws) => {
  const strict = [...new Set(raws.filter(Boolean).map(surveyToken).filter(Boolean))];
  return { strict, loose: [...new Set(strict.map(looseKey))] };
};

/** The in-page half of surveyToken, stringified — page.evaluate cannot see this module. */
const TOKEN_JS = String.raw`(function(raw){
  var GU={'૦':'0','૧':'1','૨':'2','૩':'3','૪':'4','૫':'5','૬':'6','૭':'7','૮':'8','૯':'9'};
  var GU_L={'અ':'A','આ':'AA','ઇ':'I','ઈ':'II','ઉ':'U','ઊ':'UU','એ':'E','ઐ':'AI','ઓ':'O','ઔ':'AU',
    'ક':'K','ખ':'KH','ગ':'G','ઘ':'GH','ચ':'C','છ':'CH','જ':'J','ઝ':'JH','ટ':'TT','ઠ':'TTH','ડ':'D','ઢ':'DH',
    'ણ':'NN','ત':'T','થ':'TH','દ':'DD','ધ':'DDH','ન':'N','ફ':'F','બ':'B','ભ':'BH','મ':'M','ય':'Y','ર':'R',
    'લ':'L','ળ':'LL','વ':'V','શ':'SH','ષ':'SS','સ':'S','હ':'H','ા':'AA','િ':'I','ી':'II','ુ':'U','ૂ':'UU',
    'ે':'E','ૈ':'AI','ો':'O','ૌ':'AU','ં':'NG','ઃ':'HH','્':'Q'};
  var s=String(raw==null?'':raw);
  s=s.replace(/~~/g,' ');
  s=s.replace(/[૦-૯]/g,function(c){return GU[c]||c;});
  s=s.replace(/પૈકી/g,'p').replace(/પ/g,'p');
  s=s.replace(/(?<![0-9])-|-(?![0-9])/g,'/');
  s=s.replace(/[\s/|\\]+/g,'/').replace(/^\/+|\/+$/g,'').replace(/p\/(?=\d)/g,'p');
  s=s.toUpperCase().replace(/\//g,'_');
  s=s.replace(/[^A-Z0-9_+-]/gu,function(c){
    return GU_L[c]||('U'+c.codePointAt(0).toString(16).toUpperCase().padStart(4,'0'));
  });
  s=s.replace(/_+/g,'_').replace(/^_+|_+$/g,'');
  return s;
})`;

/**
 * Pick the option whose text is our survey. On a miss, report what the site DOES offer for that
 * number instead of failing blind — Gujarati spellings drift, and a silent miss on a land record
 * is how a survey quietly stops being fetched.
 */
async function pickOption(page, selector, keys) {
  return page.evaluate(([sel, want, tokFn]) => {
    const tok = eval(tokFn);
    const loose = (s) => tok(s).replace(/_P(?=[0-9]|$)/g, 'P');
    const el = document.querySelector(sel);
    if (!el) return { val: '', text: '', raw: '', near: [] };
    const opts = Array.from(el.options).filter((o) => o.value && o.value !== '-1');
    // `raw` is the option string VERBATIM — "226/p૧ ~~ ", trailing space and all. That is what
    // survey_alias is for, and what a later run can hand straight back to the site.
    const hit = (o) => ({ val: o.value, text: (o.textContent || '').replace(/~~/g, '').trim(), raw: o.textContent || '', near: [] });
    for (const w of want.strict) { const o = opts.find((x) => tok(x.textContent) === w); if (o) return hit(o); }
    for (const w of want.loose) { const o = opts.find((x) => loose(x.textContent) === w); if (o) return hit(o); }
    const digits = String(want.strict[0] || '').replace(/\D/g, '').slice(0, 3);
    return {
      val: '', text: '', raw: '',
      near: opts.filter((o) => tok(o.textContent).replace(/\D/g, '').startsWith(digits))
        .slice(0, 12).map((o) => `${(o.textContent || '').trim()} → ${tok(o.textContent)}`),
    };
  }, [selector, keys, TOKEN_JS]);
}

// ---------------------------------------------------------------------------
// AnyRoR: the cascade
// ---------------------------------------------------------------------------

const IDS = {
  type: '#ContentPlaceHolder1_drpLandRecord',
  district: '#ContentPlaceHolder1_ddlDistrict',
  taluka: '#ContentPlaceHolder1_ddlTaluka',
  village: '#ContentPlaceHolder1_ddlVillage',
  survey: '#ContentPlaceHolder1_ddlSurveyNo',
  oldSurvey: '#ContentPlaceHolder1_ddlOldScannedSno',
  entryNo: '#ContentPlaceHolder1_txtNo',
  captchaImg: '#ContentPlaceHolder1_i_captcha_1',
  captcha: '#ContentPlaceHolder1_txtCaptcha_1, input[id*="captcha" i][type="text"]',
  captcha6: '#ContentPlaceHolder1_txt_captcha_1',   // note the extra underscore on the type-6 form
  go: '#ContentPlaceHolder1_btnGo',
};

/**
 * Geo cascade under one record type.
 *
 * Every `waitForFunction` here only proves the dropdown got repopulated; the extra fixed settles
 * are what the page actually needs before the next postback, and they are also the pacing. Do not
 * shorten them to "speed up the run" — the WAF measures exactly this.
 *
 * `retryEval` exists because a cascade postback can destroy the execution context between the wait
 * resolving and the next evaluate. One retry after a settle has always been enough.
 */
async function cascade(type, place, wantedKeys) {
  const { page } = await anyrorBrowser();
  const retryEval = async (fn) => { try { return await fn(); } catch { await page.waitForTimeout(1500); return fn(); } };

  await page.goto(ANYROR_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1800);
  await page.selectOption(IDS.type, type);
  await page.waitForTimeout(2200);
  await page.selectOption(IDS.district, place.district);
  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlTaluka')?.options.length > 1, { timeout: 30000 });
  await page.selectOption(IDS.taluka, place.taluka);
  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlVillage')?.options.length > 1, { timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.selectOption(IDS.village, place.village);

  // The selected option texts ARE the place's names in Gujarati — the site's own spelling. Read
  // them while they are on screen; place_name rows are what let a place be known by name without
  // a name ever becoming its key.
  const names = await retryEval(() => page.evaluate(() => {
    const t = (sel) => (document.querySelector(sel)?.selectedOptions?.[0]?.textContent || '').replace(/~~/g, '').trim();
    return { district: t('#ContentPlaceHolder1_ddlDistrict'), taluka: t('#ContentPlaceHolder1_ddlTaluka'), village: t('#ContentPlaceHolder1_ddlVillage') };
  }));

  // Type 6 is keyed by village + entry number: there is no survey dropdown at all.
  if (type === TYPE_VF6) { await page.waitForTimeout(2400); return { names }; }

  if (type === TYPE_VF712) {
    // The old-scanned list is huge and slow. `length > 1` races a partial postback list, so wait
    // until it is BOTH long and actually contains our option.
    await page.waitForFunction(([want, tokFn]) => {
      const tok = eval(tokFn);
      const loose = (s) => tok(s).replace(/_P(?=[0-9]|$)/g, 'P');
      const sel = document.querySelector('#ContentPlaceHolder1_ddlOldScannedSno');
      return !!sel && sel.options.length > 50
        && Array.from(sel.options).some((o) => want.strict.includes(tok(o.textContent)) || want.loose.includes(loose(o.textContent)));
    }, [wantedKeys, TOKEN_JS], { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(1000);
    const { val, text, raw, near } = await retryEval(() => pickOption(page, IDS.oldSurvey, wantedKeys));
    if (!val) throw new Error(`survey not in old-scanned dropdown.${near.length ? `\n    near: ${near.join('\n    ')}` : ''}`);
    await page.selectOption(IDS.oldSurvey, val);
    return { names, optionText: text, optionRaw: raw };
  }

  await page.waitForFunction(() => document.querySelector('#ContentPlaceHolder1_ddlSurveyNo')?.options.length > 1, { timeout: 30000 });
  await page.waitForTimeout(1000);
  const { val, text, raw, near } = await retryEval(() => pickOption(page, IDS.survey, wantedKeys));
  if (!val) throw new Error(`survey not in dropdown.${near.length ? ` Near matches:\n    ${near.join('\n    ')}` : ''}`);
  await page.selectOption(IDS.survey, val);
  return { names, optionText: text, optionRaw: raw };
}

/**
 * Read the captcha PNG. It is baked into the page as a data URI, so it is READ, never re-fetched:
 * the captcha handler rotates the code server-side on every request, so an HTTP GET of the image
 * invalidates the one currently on screen and you end up solving an answer the server has already
 * thrown away. Reloading the page is forbidden for the same family of reasons — ViewState is what
 * carries the whole cascade across a wrong-captcha postback.
 */
const captchaB64 = (page) => page.evaluate(() => {
  const img = document.querySelector('#ContentPlaceHolder1_i_captcha_1') || document.querySelector('img[src*="captcha" i]');
  const m = (img?.src || '').match(/^data:image\/\w+;base64,(.+)$/);
  return m ? m[1] : '';
});

/** A fresh captcha WITHOUT a reload — the postback keeps the cascade and the ViewState. */
async function refreshCaptcha(page) {
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {}),
    page.evaluate(() => { try { __doPostBack('ctl00$ContentPlaceHolder1$lb_refresh_1', ''); } catch (e) { /* not on this page */ } }),
  ]);
  await page.waitForTimeout(1500);
}

// A land-record ANSWER ("no such entry", "it is computerised — see the current VF-6") arrives in
// the same alert box a rejected captcha does. Retrying one burns a submit and a captcha for
// nothing, so these known answers stop the retry loop; anything else is treated as a bad read.
const ANSWER_DIALOG = /નોંધ|રેકર્ડ|મળેલ નથી|મામલતદાર|હકપત્રક|કમ્પ્યૂટરાઇઝડ/;

/**
 * Fill the captcha and press "Get Record Detail" until the site accepts, up to 3 tries.
 *
 * Acceptance is `done()` — for the integrated page, the URL becoming …InfoSurveyNoDetail…. It is
 * NOT the confidence: a wrong read at confidence 0.9665 was observed live, and a wrong captcha is
 * self-correcting (the site rejects it and we retry), so gating on confidence would only refuse
 * good solves. Confidence is telemetry.
 */
async function solveAndSubmit({ captchaInput = IDS.captcha, before, done, label }) {
  const st = await anyrorBrowser();
  const { page, jitter } = st;
  const solve = startSolver().solve;

  for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
    const b64 = await captchaB64(page);
    if (!b64) throw new Error('no captcha image on page');
    const t0 = Date.now();
    const { text, conf } = await solve(b64);
    log(`    captcha try ${t}: ${text} (conf ${conf.toFixed(3)}, ${Date.now() - t0} ms)`);
    if (DRY) return { ok: false, dry: true };

    if (before) await before();
    st.lastDialog = '';
    await page.fill(captchaInput, text);
    await jitter(600);
    // noWaitAfter: the postback routinely takes longer than Playwright's click timeout, and a
    // click that "succeeded but timed out waiting for navigation" throws away a real submit.
    await page.click(IDS.go, { noWaitAfter: true, timeout: 20000 });
    const ok = await done();
    log(`    → ${ok ? 'ACCEPTED' : 'rejected'}${st.lastDialog ? ` [${st.lastDialog.split('\n')[0].slice(0, 70)}]` : ''} (${label})`);
    if (ok) return { ok: true };
    if (st.lastDialog && ANSWER_DIALOG.test(st.lastDialog)) return { ok: false, answered: true, dialog: st.lastDialog };
    if (await isBlockedOn(page)) throw blockedError();
    await jitter(2500);
    await refreshCaptcha(page);          // refresh FIRST, then re-solve: never solve twice against
  }                                      // one page state — the second read is of a dead image
  return { ok: false, dialog: st.lastDialog };
}

const onDetail = (page, re, timeout = 90000) => async () => {
  await page.waitForURL(re, { timeout }).catch(() => {});
  await page.waitForTimeout(1500);
  return re.test(page.url());
};

// ---------------------------------------------------------------------------
// AnyRoR: the INTEGRATED record (+ deeds + નોંધ entry scans)
// ---------------------------------------------------------------------------

/**
 * Everything the type-8 detail page holds, read by label id from the PRISTINE DOM.
 *
 * By id rather than by regex over innerText: the regex form silently returns '' when the site
 * changes a label's wording, and an empty area on a land record is indistinguishable from a real
 * blank. Read this before anything rewrites the DOM.
 */
const readIntegrated = (page) => page.evaluate(() => {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const txt = (id) => clean(document.getElementById(id)?.innerText);
  const grid = (id) => {
    const t = document.getElementById(id);
    if (!t) return [];
    return Array.from(t.rows).filter((r) => !r.querySelector('th'))
      .map((r) => Array.from(r.cells).map((c) => clean(c.innerText))).filter((r) => r.some(Boolean));
  };
  return {
    // Display only — NEVER feed this to surveyToken(). AnyRoR renders the Gujarati LETTER પ
    // (U+0AAA) where the DIGIT ૫ (U+0AEB) belongs on this label: survey 851 comes back as '૮પ૧'
    // and 845/અ as '૮૪પ/અ'. surveyToken maps પ to 'p' (paiki), so those tokenize to '8P1' and
    // '84P_A' — two different parcels than the ones on screen. Identity comes from the dropdown
    // value, which uses the correct digit.
    survey_label: txt('ContentPlaceHolder1_lblSurveyNo'),
    village: txt('ContentPlaceHolder1_lblVillage'),
    taluka: txt('ContentPlaceHolder1_lblTaluka'),
    district: txt('ContentPlaceHolder1_lblDistrict'),
    area: txt('ContentPlaceHolder1_lblTotArea'),
    assessment: txt('ContentPlaceHolder1_lblTotAss'),
    tenure: txt('ContentPlaceHolder1_lblTenure'),
    land_use: txt('ContentPlaceHolder1_lblLanduse'),
    as_of: (document.body.innerText.match(/તા\.\s*([0-9/]+ [0-9:]+)\s*ની સ્થિતિએ/) || [, ''])[1] || '',
    computerised: grid('ContentPlaceHolder1_grdcmputerentry'),
    deeds: (() => {
      const t = document.getElementById('ContentPlaceHolder1_gvgarviProDet');
      if (!t) return [];
      return Array.from(t.rows).filter((r) => !r.querySelector('th'))
        .map((r) => Array.from(r.cells).map((c) => clean(c.innerText)))
        .filter((c) => c.length >= 8 && (c[2] || c[3]));
    })(),
    // The નોંધ index. RED = an old hand-written entry, which is the only kind that can have a
    // scan; blue = computerised, whose text lives in grdcmputerentry and never has one.
    entries: (() => {
      const g = document.getElementById('ContentPlaceHolder1_gvEntryResult');
      if (!g) return [];
      return Array.from(g.querySelectorAll("a[href*='Select$']")).map((a) => {
        const m = a.getAttribute('href').match(/Select\$(\d+)/);
        return m ? {
          index: +m[1], number: (a.textContent || '').trim(),
          red: /color:Red/i.test((a.getAttribute('style') || '').replace(/\s/g, '')),
        } : null;
      }).filter(Boolean);
    })(),
  };
});

/**
 * Pull one scan page with the live session cookies (ctx.request shares them), with retries.
 * A dropped GET here would otherwise be filed as "this entry has no scan", which is a wrong
 * statement about a land record — the one class of error that is not recoverable by re-running.
 */
async function getBytes(ctx, url, tries = 3) {
  for (let t = 1; t <= tries; t++) {
    const resp = await ctx.request.get(url, { timeout: 45000 }).catch((e) => ({ err: e.message }));
    if (resp && !resp.err && resp.ok()) {
      const buf = Buffer.from(await resp.body());
      if (buf.length >= 500) return buf;
    }
    if (t < tries) await sleep(1500 * t);
  }
  return null;
}

/**
 * Walk the RED entries and download their scanned pages.
 *
 * The load-bearing part is the ownership check. A RED anchor means "old hand-written entry" — it
 * does NOT mean a scan exists. When the server has no scan it renders nothing AND does not clear
 * the previous entry's #lblEntryNo/#gvImages, so the last entry's scan is still on screen. Waiting
 * for the label to merely EXIST returns instantly and files the previous entry's scan under this
 * entry's number. So we wait for the label to name THIS entry, and then verify against the
 * server's own claim in the image URL (`?…eno=<entry>`) before writing a single byte.
 */
async function captureEntries(index) {
  const { ctx, page, jitter } = await anyrorBrowser();
  const out = [];
  for (const r of index.filter((e) => e.red)) {
    await page.evaluate((i) => {
      // evaluate runs non-strict, so __doPostBack is callable; fall back to a manual form submit
      // if the page ever stops exposing it.
      try { __doPostBack('ctl00$ContentPlaceHolder1$gvEntryResult', 'Select$' + i); }
      catch (e) {
        const f = document.forms[0];
        f.__EVENTTARGET.value = 'ctl00$ContentPlaceHolder1$gvEntryResult';
        f.__EVENTARGUMENT.value = 'Select$' + i;
        f.submit();
      }
    }, r.index);
    await page.waitForFunction((want) => {
      const l = document.getElementById('ContentPlaceHolder1_lblEntryNo');
      return !!l && (l.innerText || '').replace(/[^0-9A-Za-z*/]/g, '').includes(want);
    }, r.number, { timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(1200);

    const info = await page.evaluate(() => {
      const lbl = document.getElementById('ContentPlaceHolder1_lblEntryNo');
      const gv = document.getElementById('ContentPlaceHolder1_gvImages');
      return {
        number: lbl ? (lbl.innerText || '').replace(/[^0-9A-Za-z*/]/g, '') : '',
        imgs: gv ? Array.from(gv.querySelectorAll('img')).map((i) => i.src).filter(Boolean) : [],
      };
    });
    const urlEno = info.imgs.length ? (info.imgs[0].match(/[?&]eno=([^&]+)/i) || [, ''])[1] : '';
    if (!(urlEno === r.number || info.number === r.number)) {
      log(`    entry ${r.number}: nothing rendered for it — will try the old VF-6 form`);
      out.push({ number: r.number, red: true, pages: [], missing: true });
      await jitter(1500);
      continue;
    }
    const pages = [];
    for (const src of info.imgs) {
      const buf = await getBytes(ctx, src);
      if (buf) pages.push(putBlob(buf, imageMime(buf)));
      else log(`    entry ${r.number}: a page could not be downloaded (kept as missing, not as "no scan")`);
    }
    log(`    entry ${r.number}: ${pages.length} scanned page(s)`);
    out.push({ number: r.number, red: true, pages, missing: pages.length === 0 });
    await jitter(1200);                                    // gentle between entry postbacks
  }
  return out;
}

/**
 * The dedicated old-VF-6 form (record type 6) for entries the integrated page would not render.
 * This is the by-hand step dad does: one entry number, one captcha, one page.
 *
 * The form is keyed by VILLAGE + entry number — the survey number is never sent — so an answer for
 * entry 2536 in Bharoda is the answer for every Bharoda survey that lists 2536. Answers are cached
 * in .land-state.json because re-asking costs a captcha and ~35 s, and paiki siblings (174/p1,
 * /p2, /p3) share one entry index.
 */
async function captureVf6(state, place, missing) {
  const { ctx, page, jitter } = await anyrorBrowser();
  const found = [];
  for (const r of missing) {
    const ck = `${place.district}/${place.taluka}/${place.village}/${r.number}`;
    if (state.vf6[ck]?.unavailable) { log(`    entry ${r.number}: not available [cached]`); continue; }
    log(`  old VF-6 form → entry ${r.number}`);
    await cascade(TYPE_VF6, place, { strict: [], loose: [] });
    await jitter(900);
    const res = await solveAndSubmit({
      captchaInput: IDS.captcha6,
      before: async () => { await page.fill(IDS.entryNo, r.number); },
      done: async () => {
        await page.waitForTimeout(4500);
        return page.evaluate(() => !!document.querySelector('#ContentPlaceHolder1_gvImages img, img[src*="Info6oldImage" i]'));
      },
      label: `vf6 #${r.number}`,
    });
    if (res.ok) {
      const imgs = await page.evaluate(() => Array.from(
        document.querySelectorAll('#ContentPlaceHolder1_gvImages img, img[src*="Info6oldImage" i]')).map((i) => i.src));
      const pages = [];
      for (const src of imgs) { const buf = await getBytes(ctx, src); if (buf) pages.push(putBlob(buf, imageMime(buf))); }
      if (pages.length) found.push({ number: r.number, red: true, pages, missing: false });
      state.vf6[ck] = { scan: true, pages: pages.length };
    } else if (res.answered) {
      // "The site said no" and "we failed to ask" are different facts and are never merged: only
      // a real answer is cached, so a captcha failure is retried next run.
      state.vf6[ck] = { unavailable: (res.dialog || '').replace(/\s+/g, ' ').trim().slice(0, 200) };
      log(`    entry ${r.number}: NOT AVAILABLE — ${state.vf6[ck].unavailable}`);
    }
    writeState(state);
    await jitter(4000);
  }
  return found;
}

/** Fold the per-party deed grid into one row per document, and build every synced row from it. */
function deedRows(place, surveyUid, grid) {
  const byDoc = new Map();
  for (const c of grid) {
    // Column order, confirmed against the app's DeedsInjection.deedRowsJs:
    // 0 office · 1 survey · 2 doc year · 3 doc no · 4 doc date · 5 party role · 6 party name · 7 amount
    const [office, survey, docYear, docNo, docDate, partyType, partyName, amount] = c;
    const k = `${office}|${docYear}|${docNo}`;
    if (!byDoc.has(k)) byDoc.set(k, { office, survey, docYear, docNo, docDate, amount, parties: [] });
    if (partyType || partyName) byDoc.get(k).parties.push({ type: partyType, name: partyName });
  }
  const deeds = [], parties = [], links = [];
  for (const d of byDoc.values()) {
    // A deed's identity is place + office + year + number, NEVER the survey: one document can
    // touch several surveys and several parties (confirmed live at Bhalej 174/પૈકી1).
    const du = deedUid(place, d.office, d.docYear, d.docNo);
    deeds.push({
      uid: du, place_id: place, office: d.office, doc_year: d.docYear, doc_no: d.docNo,
      doc_date: d.docDate,
      // The grid has no document-type column; the app writes '' here too. Not invented.
      doc_type: '',
      detail: JSON.stringify({ survey: d.survey, amount: d.amount, parties: d.parties }),
    });
    d.parties.forEach((p, i) => parties.push({
      // `ordinal` is the party's position in the document's own printed party list. It is a
      // synced column and part of deedPartyUid by the schema's design — unlike a scrape-variable
      // DOM ordinal, the site prints one document's parties in a fixed order.
      uid: deedPartyUid(du, p.type, p.name, i), deed_uid: du, party_type: p.type, party_name: p.name, ordinal: i,
    }));
    links.push({ uid: deedLinkUid(du, surveyUid), deed_uid: du, survey_uid: surveyUid });
  }
  return { deeds, parties, links };
}

/**
 * One survey's INTEGRATED pass: the record itself, the deeds that ride the same page, and the
 * નોંધ entry scans. Deeds have no separate fetch and no separate cascade.
 */
async function fetchIntegrated(db, state, s) {
  const { page } = await anyrorBrowser();
  const { names, optionRaw } = await cascade(TYPE_INTEGRATED, s.place, s.keys);
  await (await anyrorBrowser()).jitter(1500);
  const sub = await solveAndSubmit({
    done: onDetail(page, /InfoSurveyNoDetail/i),
    label: `integrated ${s.survey_no}`,
  });
  if (sub.dry) return { dry: true };
  if (!sub.ok) throw new Error(`captcha failed ${MAX_CAPTCHA_TRIES}× on the integrated page`);

  const rec = await readIntegrated(page);
  // The page as it came off the wire. Everything parsed above is derivable from these bytes, so
  // they are the thing worth keeping — and content-addressing them means a re-fetch that changes
  // nothing costs nothing. `record_set.blob_sha` points at it: without that column a restore
  // downloads the bytes and cannot tell what they are, because the app keeps its own pointer in
  // the LOCAL, never-synced RecordEntity.pdfPath. The column was added to BOTH mirrors
  // (packages/core/sync-schema.mjs and SyncSchema.kt) and to tools/identity/vectors.json.
  const html = putBlob(Buffer.from(await page.content(), 'utf8'), 'text/html');

  const entries = await captureEntries(rec.entries);
  const stillMissing = entries.filter((e) => e.missing);
  if (stillMissing.length) entries.push(...await captureVf6(state, s.place, stillMissing));

  if (DRY) return { dry: true };

  // ---- place names, survey metadata ----
  writeRows(db, 'place_name', [
    names.district && placeNameRow(s.place_id, 'district', names.district),
    names.taluka && placeNameRow(s.place_id, 'taluka', names.taluka),
    names.village && placeNameRow(s.place_id, 'village', names.village),
  ].filter(Boolean));
  // The dropdown string exactly as the site printed it. Keeping it is the whole point of
  // survey_alias: the next run can match on it without re-deriving anything, and it is the record
  // of how AnyRoR spells this parcel today — which is not always how dad writes it.
  if (optionRaw) writeRows(db, 'survey_alias', [{ uid: uid('sa', s.uid, optionRaw), survey_uid: s.uid, raw: optionRaw, source: 'legacy' }]);  // matches SyncParents.aliasRows
  writeRows(db, 'survey', [{
    uid: s.uid, place_id: s.place_id, token: s.token, survey_no: s.survey_no,
    area: rec.area, assessment: rec.assessment, tenure: rec.tenure, land_use: rec.land_use,
    // The site's own "as of" stamp. It moves on every scrape, so it churns this row — that is
    // honest (it is the site's statement about currency) and is exactly why record_set.as_of is
    // left null below instead of carrying the same moving value on four more rows.
    as_of: rec.as_of,
  }]);
  writeRows(db, 'blob', [html]);

  // ---- entries ----
  // Every row of the નોંધ index becomes an `entry`, not just the ones with scans: the index is
  // itself a record of which entries exist. `entry_type` is the site's own colour coding — red is
  // an old hand-written entry, blue is computerised (its text is in the page blob and it will
  // never have a scan). `blob_sha` holds page 1; the schema has one blob per entry, so a
  // multi-page scan lists every page sha in `detail`, which is stable across scrapes.
  const byNumber = new Map(entries.map((e) => [e.number, e]));
  const entryRows = [], entryBlobs = [];
  for (const idx of rec.entries) {
    const got = byNumber.get(idx.number);
    for (const b of got?.pages ?? []) entryBlobs.push(b);
    entryRows.push({
      uid: entryUid(s.uid, idx.number), survey_uid: s.uid, entry_number: idx.number,
      entry_date: null, entry_type: idx.red ? 'old' : 'computerised',
      detail: got?.pages?.length ? JSON.stringify({ pages: got.pages.map((p) => p.uid) }) : null,
      blob_sha: got?.pages?.[0]?.uid ?? null,
    });
  }
  writeRows(db, 'blob', entryBlobs);
  writeRows(db, 'entry', entryRows);

  // ---- deeds ----
  const { deeds, parties, links } = deedRows(s.place_id, s.uid, rec.deeds);
  writeRows(db, 'deed', deeds);
  writeRows(db, 'deed_party', parties);
  writeRows(db, 'deed_link', links);

  // ---- the two record_set rows this page satisfies ----
  // A DEEDS row with doc_count 0 records "checked, none found" rather than "not fetched". Without
  // it the completeness gate would report every deed-less survey as missing DEEDS forever, and
  // `fetch` would re-fetch it on every run.
  writeRows(db, 'record_set', [
    { uid: recordSetUid(s.uid, 'INTEGRATED'), survey_uid: s.uid, record_type: 'INTEGRATED', doc_count: 1, as_of: null, blob_sha: html.uid },
    // The deeds table is part of the same captured page, so it points at the same bytes.
    { uid: recordSetUid(s.uid, 'DEEDS'), survey_uid: s.uid, record_type: 'DEEDS', doc_count: deeds.length, as_of: null, blob_sha: deeds.length ? html.uid : null },
  ]);

  return {
    entries: entryRows.length, old: rec.entries.filter((e) => e.red).length,
    // The computerised (blue) entries are text, never scans; their rows live in the page blob.
    computerised: rec.computerised.length, scans: entryBlobs.length, deeds: deeds.length,
  };
}

// ---------------------------------------------------------------------------
// AnyRoR: OLD SCANNED VF-7/12 (record type 11)
// ---------------------------------------------------------------------------

// A genuine old VF-7/12 scan is a raster image with no text layer. The site's "not scanned /
// dilapidated / ઉપલબ્ધ નથી / does not exist" answer is a GENERATED TEXT PDF — so any short
// extractable text at all means placeholder, and the wording does not have to be matched.
const PLACEHOLDER = /શકેલ નથી|શકલ નથી|જર્જરીત|ઉપલબ્ધ નથી|does not exist|not available|record not found/i;

/**
 * `-l 3` = first three pages only: fast, and a multi-page scan whose later pages carry text is not
 * misjudged. The two collapses are different on purpose — `compact` (all whitespace removed) is
 * the "is there any text at all" floor, `plain` (whitespace → single space) is the "is it short"
 * ceiling. A raster scan yields essentially only form feeds, so it fails the floor and is kept.
 * A missing or broken `pdftotext` fails OPEN: weed nothing rather than delete real scans.
 */
function isPlaceholder(bytes) {
  // Outside the blob store on purpose: that directory is content-addressed and nothing but a
  // finished blob may ever appear in it.
  const tmp = join(tmpdir(), `land-weed-${process.pid}.pdf`);
  try {
    writeFileSync(tmp, bytes);
    const raw = execFileSync('pdftotext', ['-l', '3', tmp, '-'], { encoding: 'utf8' });
    const compact = raw.replace(/\s+/g, '');
    const plain = raw.replace(/\s+/g, ' ').trim();
    return PLACEHOLDER.test(raw) || (compact.length >= 10 && plain.length < 300);
  } catch { return false; }
  finally { rmSync(tmp, { force: true }); }
}

/** Grid rows: only the ones with a Select$ anchor, so header and footer fall out naturally. */
const parseVf712Rows = (page) => page.$$eval('#ContentPlaceHolder1_gvResult tr', (trs) => trs.map((tr) => {
  const cells = Array.from(tr.cells).map((c) => c.innerText.trim());
  const a = tr.querySelector("a[href*='Select$']");
  const m = a ? a.getAttribute('href').match(/Select\$(\d+)/) : null;
  return m ? {
    selectIndex: +m[1], period: cells[1] || '', thok: cells[2] || '',
    block: cells[3] || '', oldSurvey: cells[4] || '', status: cells[5] || '',
  } : null;
}).filter(Boolean));

/**
 * One row's PDF. Firing Select$N in the SAME frame re-renders the grid plus an
 * `<object class="literal_pdf" data="…PDFView1.aspx?detail=<TOKEN>">`; the token is minted per
 * postback and carries `/ + =`, so it is used VERBATIM and never re-encoded. Chrome's own load of
 * that object is what the ctx.route above intercepts, which is where the bytes usually come from;
 * the direct GET is the fallback when the embed is present but not fetched.
 */
async function fetchRowPdf(selectIndex) {
  const { ctx, page, pdfCaptures } = await anyrorBrowser();
  // Drop everything captured for the previous row before firing this one. Two reasons, both
  // load-bearing: a leftover body would be filed under THIS row's period, and holding every PDF
  // of a 26-row survey in memory is a leak with no upside.
  pdfCaptures.length = 0;
  await page.evaluate((n) => {
    try { __doPostBack('ctl00$ContentPlaceHolder1$gvResult', 'Select$' + n); }
    catch (e) {
      const f = document.forms[0];
      f.__EVENTTARGET.value = 'ctl00$ContentPlaceHolder1$gvResult';
      f.__EVENTARGUMENT.value = 'Select$' + n;
      f.submit();
    }
  }, selectIndex);
  await page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {});

  let cap = null;
  for (let i = 0; i < 30 && !cap; i++) { await page.waitForTimeout(500); cap = pdfCaptures.find((c) => c.body || c.err); }
  if (!cap || cap.err) {
    const src = await page.evaluate(() => {
      const o = document.querySelector('object.literal_pdf[data], object[data*="PDFView1" i], embed[src*="PDFView1" i]');
      return o ? (o.getAttribute('data') || o.getAttribute('src') || '').split('#')[0] : '';
    });
    if (!src) return { err: cap?.err || 'no PDF response and no embed on the page' };
    const buf = await getBytes(ctx, src, 2);
    if (!buf) return { err: 'embed GET failed' };
    cap = { body: buf, cd: '' };
  }
  // Strip any leading garbage: the response is sometimes an HTML preamble with the PDF appended,
  // and a ~536-byte body with no %PDF at all is the site's stale-token error page.
  const i = cap.body.indexOf('%PDF');
  return i < 0 ? { err: 'no %PDF in the response body' } : { buf: cap.body.slice(i) };
}

const startYear = (period) => { const m = String(period).match(/(\d{4})/); return m ? +m[1] : 9999; };

async function fetchVf712(db, s) {
  const { page, jitter } = await anyrorBrowser();
  await cascade(TYPE_VF712, s.place, s.keys);
  await page.waitForTimeout(2500);
  const sub = await solveAndSubmit({
    done: onDetail(page, /InfoOld712Detail/i),
    label: `vf712 ${s.survey_no}`,
  });
  if (sub.dry) return { dry: true };
  if (!sub.ok) throw new Error(`captcha failed ${MAX_CAPTCHA_TRIES}× on the VF-7/12 page`);

  const rows = await parseVf712Rows(page);
  log(`    grid: ${rows.length} row(s); statuses: ${[...new Set(rows.map((r) => r.status))].join(', ') || '—'}`);

  const blobs = [], scans = [];
  for (const r of rows) {
    if (!/ok/i.test(r.status)) continue;                 // the site already says there is nothing
    const res = await fetchRowPdf(r.selectIndex);
    if (!res.buf) { log(`    row ${r.selectIndex} ${r.period}: FAILED (${res.err})`); await jitter(1200); continue; }
    if (res.buf.length < 1500 || isPlaceholder(res.buf)) {
      log(`    row ${r.selectIndex} ${r.period}: weeded (placeholder / too small)`);
      await jitter(1500);
      continue;
    }
    const b = putBlob(res.buf, 'application/pdf');
    blobs.push(b);
    scans.push({
      // selectIndex is deliberately absent from the uid: it is a DOM ordinal that moves between
      // scrapes. Period/thok/block/old_survey are what the document actually is.
      uid: vfScanUid(s.uid, r.period, r.thok, r.block, r.oldSurvey),
      survey_uid: s.uid, period: r.period, thok: r.thok, block: r.block,
      old_survey: r.oldSurvey, blob_sha: b.uid,
    });
    log(`    row ${r.selectIndex} ${r.period}: ✓ ${(res.buf.length / 1024).toFixed(0)} KB`);
    await jitter(1500);                                  // the burst-shaped part of the whole run
  }
  if (DRY) return { dry: true };

  scans.sort((a, b) => startYear(a.period) - startYear(b.period));
  writeRows(db, 'blob', blobs);
  writeRows(db, 'vf_scan', scans);
  writeRows(db, 'record_set', [{
    uid: recordSetUid(s.uid, 'VF712'), survey_uid: s.uid, record_type: 'VF712',
    doc_count: scans.length, as_of: null,
  }]);

  // ---- survey_link CANDIDATES ----
  // §2: the old-scanned numbers do not map 1:1 onto current survey numbers, so auto-matching may
  // PROPOSE and dad decides. These are the only survey_link rows this file ever writes, they are
  // always state='candidate', and they go through writeRows (fromScraper: true) so the merge
  // engine refuses any that would overrule a confirmed/rejected/manual state. A rejection is
  // knowledge: it is stored, so auto-matching cannot re-propose the same wrong link forever.
  const offered = [...new Set(rows.flatMap((r) => [r.oldSurvey, r.block]).filter(Boolean))];
  const candidates = rank(s.token, offered)
    .filter((c) => c.token && c.token !== s.token)
    .map((c) => linkRow(s.uid, c.token, 'candidate', 'scan'));
  const res = writeRows(db, 'survey_link', candidates);
  if (candidates.length) log(`    ${candidates.length} old-survey candidate(s) proposed (${res.rejected} refused by a curated state)`);

  return { scans: scans.length, candidates: candidates.length };
}

// ---------------------------------------------------------------------------
// iRCMS (land cases) — a different site, a different captcha, no CNN
// ---------------------------------------------------------------------------

/**
 * The iRCMS captcha is an SVG whose answer sits in plain <text> nodes: fetch it, sort the nodes by
 * x, join. Exact by construction — no OCR, no model. Inlined rather than imported because this
 * file may only import from packages/core.
 *
 * The same one-round rule as AnyRoR applies for the opposite reason: POSTing /return_captcha
 * REGENERATES the server-side code, so the code returned here is the one the server currently
 * expects, and solving twice against one page state invalidates the first answer.
 */
const IRCMS_SEARCH = `
  (async ({ dist, taluka, village }) => {
    const tok = document.querySelector('input[name="_token"]')?.value;
    if (!tok) return { kind: 'error', err: 'no _token on page' };
    const r = await fetch('https://ircms.gujarat.gov.in/return_captcha', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '_token=' + encodeURIComponent(tok),
    });
    const svg = (await r.json().catch(() => null))?.captcha_svg;
    if (!svg) return { kind: 'error', err: 'no captcha_svg in response' };
    const code = Array.from(new DOMParser().parseFromString(svg, 'image/svg+xml').querySelectorAll('text'))
      .map((t) => ({ x: +t.getAttribute('x'), ch: t.textContent }))
      .sort((a, b) => a.x - b.x).map((t) => t.ch).join('');
    if (!code) return { kind: 'error', err: 'no <text> nodes parsed' };

    const body = new URLSearchParams({
      dist, taluka, village,
      surveyno: document.querySelector('#sel_survey_no').value,
      captcha_code: code, _token: tok,
    });
    const res = await fetch('https://ircms.gujarat.gov.in/ViewSurveyListController', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    const data = await res.json().catch(() => null);
    if (!data || data.success === false) {
      const msg = (data && data.message) || 'bad response';
      return /captcha|invalid/i.test(msg) ? { kind: 'badcaptcha', msg } : { kind: 'norecord', msg };
    }
    const strip = (h) => { const d = document.createElement('div'); d.innerHTML = h || ''; return d.textContent.replace(/\\s+/g, ' ').trim(); };
    const cases = [];
    for (const k in data) {
      const v = data[k];
      if (!v || !v.sr_no) continue;
      const d = document.createElement('div'); d.innerHTML = v.view || '';
      const btn = d.querySelector('.view_status');
      const caseStr = strip(v.case_str);
      cases.push({
        case_str: caseStr, status: (caseStr.match(/\\(([^)]+)\\)/) || [, ''])[1] || '',
        office: strip(v.offname), dtv: strip(v.dtv), survey: strip(v.sno_str), parties: strip(v.pet_res),
        data_id: btn?.getAttribute('data-id')?.trim() || '',
        offcode: btn?.getAttribute('data-offcode')?.trim() || '',
        survno: btn?.getAttribute('data-survno') || '',
      });
    }
    return { kind: cases.length ? 'rows' : 'norecord', cases };
  })`;

/** Header fields off one case-detail page, read the same way the app's iRCMS driver does. */
const readCase = (detail) => detail.evaluate(() => {
  const clean = (s) => (s || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  const body = clean(document.body.innerText);
  const grab = (re) => (body.match(re) || [, ''])[1]?.trim() || '';
  return {
    registration_no: grab(/Registration No\s*:\s*(.+?)\s*\|?\s*(?:Registration Date|\(\d|\n|$)/i),
    case_status: grab(/Case Status\s*:\s*([^\n]+)/i),
    disposal_date: grab(/Case Disposal Date\s*:\s*([^\n]+)/i),
    disposal_type: grab(/Disposal Type\s*:\s*([^\n]+)/i),
    court_no: grab(/Court No\s*:\s*([^\n]+)/i),
    no_appellant: grab(/No Of Appellant\s*:\s*([^\n]+)/i),
    orders: Array.from(document.querySelectorAll('form'))
      .filter((f) => /download_order/i.test(f.getAttribute('action') || ''))
      .map((f) => {
        const fields = {};
        f.querySelectorAll('input').forEach((i) => { if (i.name) fields[i.name] = i.value; });
        return { action: new URL(f.getAttribute('action'), location.href).href, fields };
      }).filter((x) => x.fields.f),
  };
});

async function fetchIrcms(db, s) {
  const { ctx, page, jitter } = await ircmsBrowser();
  if (await isBlockedOn(page)) throw blockedError();

  // Re-cascade only when the page is not already sitting on this village with a live survey list.
  const ready = await page.evaluate((v) => document.querySelector('#sel_village')?.value === v
    && document.querySelector('#sel_survey_no')?.options.length > 1, s.place.village).catch(() => false);
  if (!ready) {
    await page.goto(IRCMS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('input[name="_token"]', { state: 'attached', timeout: 30000 });
    await page.selectOption('#sel_district', s.place.district);
    await page.waitForFunction(() => document.querySelector('#sel_taluka')?.options.length > 1, { timeout: 20000 });
    await page.selectOption('#sel_taluka', s.place.taluka);
    await page.waitForFunction(() => document.querySelector('#sel_village')?.options.length > 1, { timeout: 20000 });
    await page.selectOption('#sel_village', s.place.village);
    await page.waitForFunction(() => document.querySelector('#sel_survey_no')?.options.length > 1, { timeout: 25000 });
  }
  const { val, text, near } = await pickOption(page, '#sel_survey_no', s.keys);
  if (!val) throw new Error(`survey not in the iRCMS dropdown.${near.length ? `\n    near: ${near.join('\n    ')}` : ''}`);
  await page.selectOption('#sel_survey_no', val);
  // A dry run stops here, before the search POST: that POST consumes a captcha round and is a
  // real query against the site, which is exactly what --dry promises not to do.
  if (DRY) { log(`    matched "${text}" — dry, not searching`); return { dry: true }; }

  let outcome = null;
  for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
    outcome = await page.evaluate(`(${IRCMS_SEARCH})(${JSON.stringify({ dist: s.place.district, taluka: s.place.taluka, village: s.place.village })})`);
    if (outcome.kind !== 'badcaptcha') break;
    await jitter(900);
  }
  if (outcome.kind === 'error') throw new Error(`iRCMS: ${outcome.err}`);
  // A rejected captcha is NOT an answer. Falling through here would write record_set(IRCMS,
  // doc_count 0) — "checked, none found" — and the completeness gate would never ask again.
  if (outcome.kind === 'badcaptcha') throw new Error(`iRCMS captcha rejected ${MAX_CAPTCHA_TRIES}×`);

  const cases = outcome.kind === 'rows' ? outcome.cases.filter((c) => c.data_id) : [];
  log(`    ${cases.length} case(s)${outcome.kind === 'norecord' && outcome.msg ? `  [${String(outcome.msg).slice(0, 80)}]` : ''}`);

  const blobs = [], caseRows = [], orderRows = [];
  const seen = new Set();
  for (const c of cases) {
    if (seen.has(c.data_id)) continue;                  // the list can repeat a case id
    seen.add(c.data_id);
    // Open the detail by KEY (a form submit into a new tab), never by clicking the rebuilt table:
    // the click path stalls under Playwright, and the key path never touches the UI.
    const ck = Buffer.from(`${c.data_id}:${c.offcode}:${c.survno}`, 'utf8').toString('base64');
    let detail = null;
    try {
      [detail] = await Promise.all([
        ctx.waitForEvent('page', { timeout: 45000 }),
        page.evaluate((k) => { const el = document.querySelector('#casekey'); el.value = k; el.form.submit(); }, ck),
      ]);
      await detail.waitForLoadState('domcontentloaded').catch(() => {});
      await detail.waitForTimeout(2500);
      const meta = await readCase(detail);
      const cu = caseUid(s.uid, c.data_id);
      caseRows.push({
        // Keyed on data_id — iRCMS's own case id — so a case scraped here and on the phone is ONE
        // row. sr_no and case_index are payload; they move between scrapes and never enter a uid.
        uid: cu, survey_uid: s.uid, data_id: c.data_id,
        case_no: meta.registration_no || c.case_str, case_status: meta.case_status || c.status,
        office: c.office, dtv: c.dtv, parties: c.parties, survno: c.survey,
        disposal_date: meta.disposal_date, disposal_type: meta.disposal_type,
        no_appellant: meta.no_appellant, court_no: meta.court_no,
      });
      // Only the ORDER PDF is stored: it came off the wire. The case detail is stored as the
      // ircms_case row itself — printing the page to PDF would be a derived artifact whose sha
      // moves on every render, which would churn the blob store forever while meaning nothing.
      for (let k = 0; k < meta.orders.length; k++) {
        const f = meta.orders[k];
        // The bare POST gets a 500 "Server Error" page from iRCMS; Referer + a desktop UA +
        // identity encoding are what make it serve the PDF (copied from the app's downloader).
        const resp = await ctx.request.post(f.action, {
          form: f.fields, timeout: 90000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36',
            Accept: 'application/pdf,image/*,*/*',
            'Accept-Encoding': 'identity',
            Referer: 'https://ircms.gujarat.gov.in/viewnewcasestatus',
          },
        }).catch((e) => ({ err: e.message }));
        if (resp.err || !resp.ok()) { log(`    case ${c.data_id} order ${k + 1}: FAILED`); continue; }
        let buf = Buffer.from(await resp.body());
        const i = buf.indexOf('%PDF');
        if (i < 0) { log(`    case ${c.data_id} order ${k + 1}: not a PDF`); continue; }
        buf = buf.subarray(i);
        const b = putBlob(buf, 'application/pdf');
        blobs.push(b);
        // `ordinal` is in the uid here by the schema's own design (ircms_order keys an order by
        // its position within its case) — the one place an ordinal is identity rather than payload.
        orderRows.push({ uid: orderUid(cu, k), case_uid: cu, ordinal: k, blob_sha: b.uid });
      }
    } catch (e) {
      log(`    case ${c.data_id}: ${e.message.split('\n')[0]}`);
    } finally {
      if (detail) await detail.close().catch(() => {});
    }
    await jitter(1200);
  }

  writeRows(db, 'blob', blobs);
  writeRows(db, 'ircms_case', caseRows);
  writeRows(db, 'ircms_order', orderRows);
  // 0 cases is an ANSWER ("checked, none found"), not a gap — same reason as DEEDS above.
  writeRows(db, 'record_set', [{
    uid: recordSetUid(s.uid, 'IRCMS'), survey_uid: s.uid, record_type: 'IRCMS',
    doc_count: caseRows.length, as_of: null,
  }]);
  return { cases: caseRows.length, orders: orderRows.length };
}

// ---------------------------------------------------------------------------
// What is missing
// ---------------------------------------------------------------------------

/** Every live survey, with its place codes, its dropdown keys and the record types it lacks. */
function surveysWithGaps(db, { only } = {}) {
  // A record type counts as HELD only if this laptop actually holds the bytes it points at.
  //
  // "There is a row" is not the same as "there is a document". A row imported from the phone
  // names a blob whose bytes live on the phone, so a laptop that trusts the row will report the
  // survey complete, push a manifest naming bytes it never had, and leave the document
  // unrecoverable the moment the phone is wiped. Measured on the real tablet import: 29 vf_scan
  // rows across 5 surveys pointed at bytes this laptop had never seen.
  //
  // Where the documents live, per type:
  //   INTEGRATED / DEEDS -> record_set.blob_sha (the captured page)
  //   VF712              -> every vf_scan.blob_sha for the survey
  //   IRCMS              -> every ircms_order.blob_sha under the survey's cases
  const haveBlob = (sha) => !!sha && existsSync(blobPath(sha));
  const scansBySurvey = new Map();
  for (const r of db.prepare('SELECT survey_uid, blob_sha FROM vf_scan WHERE deleted = 0').all()) {
    if (!scansBySurvey.has(r.survey_uid)) scansBySurvey.set(r.survey_uid, []);
    scansBySurvey.get(r.survey_uid).push(r.blob_sha);
  }
  const ordersBySurvey = new Map();
  for (const r of db.prepare(
    'SELECT c.survey_uid AS survey_uid, o.blob_sha AS blob_sha FROM ircms_order o ' +
    'JOIN ircms_case c ON c.uid = o.case_uid WHERE o.deleted = 0 AND c.deleted = 0').all()) {
    if (!ordersBySurvey.has(r.survey_uid)) ordersBySurvey.set(r.survey_uid, []);
    ordersBySurvey.get(r.survey_uid).push(r.blob_sha);
  }

  const held = new Map();
  for (const r of db.prepare('SELECT survey_uid, record_type, doc_count, blob_sha FROM record_set WHERE deleted = 0').all()) {
    // `[].every()` is TRUE. A record_set that CLAIMS documents while carrying no child rows at
    // all would therefore pass "all its blobs are held" vacuously — and it did: all 9 Bharoda
    // surveys claimed 4-12 VF-7/12 documents and 29 iRCMS cases with zero vf_scan and zero
    // ircms_case rows, and the gate called every one of them complete. 59 documents that exist
    // only on the tablet were one "safe to uninstall" away from being destroyed.
    //
    // So doc_count is the claim and the child rows are the evidence, and the claim only counts
    // as met when the evidence exists AND its bytes are held. doc_count 0 is a real answer
    // ("checked, none found") and stays complete.
    const covers = (claim, children) =>
      !claim ? true : children.length > 0 && children.every(haveBlob);

    let ok;
    if (r.record_type === 'INTEGRATED') ok = haveBlob(r.blob_sha);
    else if (r.record_type === 'DEEDS') ok = !r.doc_count || haveBlob(r.blob_sha);
    else if (r.record_type === 'VF712') ok = covers(r.doc_count, scansBySurvey.get(r.survey_uid) ?? []);
    else ok = covers(r.doc_count, ordersBySurvey.get(r.survey_uid) ?? []);
    if (!ok) continue;
    if (!held.has(r.survey_uid)) held.set(r.survey_uid, new Set());
    held.get(r.survey_uid).add(r.record_type);
  }
  const aliases = new Map();
  for (const r of db.prepare('SELECT survey_uid, raw FROM survey_alias WHERE deleted = 0').all()) {
    if (!aliases.has(r.survey_uid)) aliases.set(r.survey_uid, []);
    aliases.get(r.survey_uid).push(r.raw);
  }
  const out = [];
  for (const r of db.prepare('SELECT uid, place_id, token, survey_no FROM survey WHERE deleted = 0 ORDER BY place_id, token').all()) {
    if (only && ![r.uid, r.token, r.survey_no].includes(only)) continue;
    const place = parsePlaceId(r.place_id);
    // Every raw form we know for this survey, as dropdown keys in both tiers. The site writes the
    // same parcel several ways; matching on all of them is what stops a real survey being "not in
    // the dropdown" because dad's spelling differs from the site's.
    const keys = dropdownKeys([r.survey_no, r.token, ...(aliases.get(r.uid) ?? [])]);
    out.push({
      uid: r.uid, place_id: r.place_id, token: r.token, survey_no: r.survey_no, place, keys,
      have: held.get(r.uid) ?? new Set(),
      missing: RECORD_TYPES.filter((t) => !(held.get(r.uid) ?? new Set()).has(t)),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function cmdInit() {
  const db = openDb();
  mkdirSync(BLOBS, { recursive: true });
  const s = readState();
  writeState(s);
  log(`db      ${DB_PATH}`);
  log(`blobs   ${BLOBS}`);
  log(`state   ${STATE_PATH}  (device ${s.device}, lamport ${s.lamport})`);
  log(`tables  ${SYNC_TABLES.length} — the same schema as the phone (packages/core/sync-schema.mjs)`);
  db.close();
}

function cmdImport(file) {
  if (!file) die('usage: land.mjs import <handover.ndjson>');
  if (!existsSync(file)) die(`no such file: ${file}`);
  const db = openDb();
  // One transaction: importBundle otherwise autocommits per row, and dad's export is the one file
  // that must land completely or not at all.
  db.exec('BEGIN');
  let counts;
  try {
    // fromScraper is FALSE here: this is another device's database, not a scrape. It carries his
    // decisions (marks, curated survey_links) and must be able to write them.
    counts = DB.importBundle(db, readFileSync(file, 'utf8'));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); die(`import failed, nothing written: ${e.message}`); }

  log(`imported ${file}`);
  log(`  ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('  ')}`);
  const missingBytes = db.prepare('SELECT uid FROM blob WHERE deleted = 0').all()
    .filter((b) => !existsSync(blobPath(b.uid))).length;
  if (missingBytes) {
    log(`  ${missingBytes} blob row(s) name bytes this laptop does not hold — they are on the phone`);
    log('  or in R2; the rows are still correct, and a re-fetch or a pull fills them in.');
  }
  log(`  surveys now: ${count(db, 'SELECT COUNT(*) n FROM survey WHERE deleted = 0')}`);
  db.close();
}

/**
 * Add one survey by hand.
 *
 *   land.mjs add 222/3/p1 --place=gj:15:03:029
 *   land.mjs add 222/3/p1 --village=029 --district=15 --taluka=03
 *   land.mjs add 222/3/p1 --village=ભરોડા          (resolved against places already in the DB)
 *
 * Writes `survey` + `survey_alias` (the raw form is preserved verbatim — that string is what
 * selectOption needs) and, when the codes are given, `place`. Never a mark, never a survey_link.
 *
 * An `add` of a survey that already exists NEVER rewrites its `survey` row. The row that is
 * already there carries area/assessment/tenure/land_use scraped off the site; re-adding by hand
 * would stamp nulls over all of it and, being newer, would win the merge and push that loss to
 * every other device. Only the alias is added, which is purely additive.
 */
function cmdAdd(raw) {
  if (!raw) die('usage: land.mjs add <survey> [--place=gj:15:03:029 | --village=<code|name> --district= --taluka=]');
  const db = openDb();
  const token = surveyToken(raw);
  if (!token) die(`"${raw}" tokenizes to nothing — refusing to invent a survey`);

  let pid = arg('place');
  const village = arg('village'), district = arg('district'), taluka = arg('taluka');
  if (!pid && village && district && taluka) pid = placeId(district, taluka, village);
  if (!pid && village) {
    // Resolve against places the DB already knows, by code or by any recorded name.
    const rows = db.prepare(`
      SELECT p.uid, p.village_code, (SELECT GROUP_CONCAT(n.name, '|') FROM place_name n WHERE n.place_id = p.uid AND n.deleted = 0) names
        FROM place p WHERE p.deleted = 0`).all();
    const hit = rows.filter((r) => r.village_code === village || String(r.names || '').split('|').some((n) => n && n.includes(village)));
    if (hit.length === 1) pid = hit[0].uid;
    else if (hit.length > 1) die(`"${village}" matches ${hit.length} places: ${hit.map((h) => h.uid).join(', ')} — pass --place=`);
  }
  if (!pid) {
    const all = db.prepare('SELECT uid FROM place WHERE deleted = 0').all();
    if (all.length === 1) pid = all[0].uid;              // the unambiguous case, and the common one
    else die('cannot tell which place — pass --place=gj:DD:TT:VVV, or --village= with --district= and --taluka=');
  }

  const codes = parsePlaceId(pid);
  if (codes) writeRows(db, 'place', [{ uid: pid, district_code: codes.district, taluka_code: codes.taluka, village_code: codes.village }]);
  else if (!count(db, 'SELECT COUNT(*) n FROM place WHERE uid = ?', pid)) die(`place ${pid} is not in the DB and has no cascade codes`);

  const su = `${pid}/${token}`;
  const existed = count(db, 'SELECT COUNT(*) n FROM survey WHERE uid = ? AND deleted = 0', su) > 0;
  if (!existed) {
    writeRows(db, 'survey', [{
      uid: su, place_id: pid, token, survey_no: raw,
      area: null, assessment: null, tenure: null, land_use: null, as_of: null,
    }]);
  }
  writeRows(db, 'survey_alias', [{ uid: uid('sa', su, raw), survey_uid: su, raw, source: 'legacy' }]);  // matches SyncParents.aliasRows

  const s = surveysWithGaps(db, { only: su })[0];
  log(`${existed ? 'already had' : 'added'} ${su}   (token ${token}, raw "${raw}")`);
  log(s?.missing.length
    ? `missing: ${s.missing.join(', ')} — run  node packages/sync/land.mjs fetch`
    : 'complete — every record type is already held');
  db.close();
}

/** One survey, all of its missing record types. Returns false if the run must stop (WAF). */
async function fetchSurvey(db, state, s, want) {
  const todo = want.filter((t) => s.missing.includes(t));
  // DEEDS has no fetch of its own — it rides the type-8 page, so it is satisfied by INTEGRATED.
  const doIntegrated = todo.includes('INTEGRATED') || todo.includes('DEEDS');
  log(`\n── ${s.uid}   (${s.survey_no})   missing: ${s.missing.join(', ') || 'nothing'}`);

  try {
    if (doIntegrated) {
      const { page } = await anyrorBrowser();
      if (await isBlockedOn(page)) throw blockedError();
      log('  integrated (+ deeds + નોંધ entries)…');
      const r = await fetchIntegrated(db, state, s);
      if (!r.dry) log(`  ✔ ${r.entries} entries (${r.old} old/red, ${r.scans} scanned pages, ${r.computerised} computerised), ${r.deeds} deeds`);
    }
    if (todo.includes('VF712')) {
      const { page, jitter } = await anyrorBrowser();
      // Each record type is a fresh AnyRoR page load, so it is spaced like a fresh survey would
      // be. The sleep sits BEFORE the load rather than after the previous one, so the last type
      // of a survey does not sleep twice (here, then again between surveys).
      if (doIntegrated) await jitter(8000);
      if (await isBlockedOn(page)) throw blockedError();
      log('  old scanned VF-7/12…');
      const r = await fetchVf712(db, s);
      if (!r.dry) log(`  ✔ ${r.scans} scan(s) kept, ${r.candidates} old-survey candidate(s)`);
    }
    if (todo.includes('IRCMS')) {
      // A different site with its own FortiWeb, and a search that costs one page load rather than
      // a cascade per survey — hence its own, shorter spacing (the AnyRoR numbers are not a
      // universal politeness constant, they are that WAF's).
      log('  iRCMS land cases…');
      const r = await fetchIrcms(db, s);
      if (!r.dry) log(`  ✔ ${r.cases} case(s), ${r.orders} order PDF(s)`);
      await (await ircmsBrowser()).jitter(1500);
    }
    return true;
  } catch (e) {
    log(`  ERROR: ${e.message.split('\n')[0]}`);
    if (e.blocked) {
      // A block breaks the WHOLE run. Never retry into a ban: the next request is what turns a
      // rate-limit into an IP block. Wait it out, or come back on a different residential IP.
      log('  WAF BLOCK — stopping. Wait it out or switch to a fresh residential IP.');
      return false;
    }
    return true;                                          // a normal error only skips this survey
  }
}

async function cmdFetch() {
  const db = openDb();
  const state = readState();
  const want = (arg('types', RECORD_TYPES.join(','))).split(',').map((t) => t.trim().toUpperCase()).filter(Boolean);
  const limit = Number(arg('limit', 0)) || 0;

  let targets = surveysWithGaps(db, { only: arg('survey') }).filter((s) => s.missing.some((m) => want.includes(m)));
  const provisional = targets.filter((s) => !s.place);
  targets = targets.filter((s) => s.place);
  if (limit) targets = targets.slice(0, limit);

  if (provisional.length) {
    log(`${provisional.length} survey(s) skipped: their place id is provisional (${isProvisionalPlace(provisional[0].place_id) ? 'gj?:' : '?'}) and has no cascade codes.`);
  }
  if (!targets.length) { log('nothing to fetch — nothing matched, or every match already holds every record type'); db.close(); return; }
  log(`${targets.length} survey(s) to fetch${DRY ? '   [DRY RUN — cascades and solves, never submits]' : ''}`);

  for (let i = 0; i < targets.length; i++) {
    log(`\n[${i + 1}/${targets.length}]`);
    const ok = await fetchSurvey(db, state, targets[i], want);
    writeState(state);
    if (!ok) break;
    // Plain sleep, not page.waitForTimeout: an iRCMS-only run must not have to open a Chrome on
    // the AnyRoR profile just to wait.
    if (i < targets.length - 1) await jitterSleep(8000);   // be a polite visitor
  }
  db.close();
  await shutdown();
}

/**
 * Upload everything new: blob bytes first, then ONE database batch.
 *
 * Blobs first, always. A batch that names a blob R2 does not hold yet would hand the phone a
 * dangling reference for as long as the next push takes.
 */
async function cmdPush() {
  const db = openDb();
  const state = readState();
  const have = await remoteKeys();

  const blobs = db.prepare('SELECT uid, size FROM blob WHERE deleted = 0 ORDER BY uid').all();
  let sent = 0, bytes = 0, absent = 0;
  for (const b of blobs) {
    const key = `blobs/${b.uid}`;
    if (have.has(key)) continue;
    const p = blobPath(b.uid);
    if (!existsSync(p)) { absent++; continue; }           // named by an imported row; bytes elsewhere
    const buf = readFileSync(p);
    await putObject(key, buf, { kind: 'blob', size: buf.length });
    sent++; bytes += buf.length;
    if (sent % 25 === 0) log(`  ${sent} blobs…`);
  }
  log(`blobs: ${sent} uploaded (${(bytes / 1e6).toFixed(1)} MB), ${blobs.length - sent - absent} already in R2${absent ? `, ${absent} not held locally` : ''}`);

  const since = flag('full') ? 0 : state.watermark;
  const upto = DB.maxUpdatedAt(db);
  const bundle = DB.exportBundle(db, since);
  const rows = bundle.split('\n').filter(Boolean).length - 1;   // minus the header line
  if (rows <= 0) { log(`batch: nothing new since watermark ${since}`); db.close(); return; }

  // Bump and PERSIST the lamport before the upload: a crash between the two must never let the
  // next run reuse the key and overwrite a batch already in R2. A skipped number costs nothing.
  state.lamport += 1;
  writeState(state);
  const key = `db/${state.device}/${state.lamport}.ndjson.gz`;
  const gz = gzipSync(Buffer.from(bundle, 'utf8'));
  await putObject(key, gz, { kind: 'batch', size: gz.length, lamport: state.lamport });
  state.watermark = upto;
  writeState(state);
  log(`batch: ${rows} row(s) → ${key} (${(gz.length / 1024).toFixed(0)} KB), watermark ${since} → ${upto}`);
  db.close();
  return state.lamport;
}

/**
 * claim → fetch → push → done, forever.
 *
 * The queue is a table, not a message: the claim is an atomic conditional update in D1, so exactly
 * one worker can hold a job, and a laptop that dies mid-job releases it by claim expiry rather than
 * by anyone noticing. If this laptop is off, the jobs simply wait.
 */
async function cmdWatch() {
  const base = Number(arg('idle', 20)) * 1000;
  let idle = base;
  for (;;) {
    let job;
    try { job = (await api('/land/jobs/claim', { method: 'POST' })).body; }
    catch (e) { log(`claim failed: ${e.message}`); await sleep(idle = Math.min(idle * 2, 300000)); continue; }

    if (!job) { await sleep(idle = Math.min(Math.round(idle * 1.5), 300000)); continue; }
    idle = base;
    log(`\n▶ claimed ${job.id} → ${job.survey_uid}`);

    const db = openDb();
    const state = readState();
    try {
      const place = parsePlaceId(job.survey_uid.split('/')[0]);
      if (!place) throw new Error('provisional place id — no cascade codes, cannot fetch');
      // A job may name a survey this laptop has never seen. The place codes and the token are both
      // in the uid, so ensure the parents exist and fetch it; the integrated capture fills in the
      // metadata. Nothing is invented — the codes are the site's own.
      const pid = job.survey_uid.split('/')[0], tok = job.survey_uid.slice(pid.length + 1);
      writeRows(db, 'place', [{ uid: pid, district_code: place.district, taluka_code: place.taluka, village_code: place.village }]);
      if (!count(db, 'SELECT COUNT(*) n FROM survey WHERE uid = ?', job.survey_uid)) {
        writeRows(db, 'survey', [{
          uid: job.survey_uid, place_id: pid, token: tok, survey_no: tok.replace(/_/g, '/'),
          area: null, assessment: null, tenure: null, land_use: null, as_of: null,
        }]);
      }
      const s = surveysWithGaps(db, { only: job.survey_uid })[0];
      if (!s) throw new Error('survey row vanished between write and read');
      const ok = await fetchSurvey(db, state, s, RECORD_TYPES);
      writeState(state);
      db.close();
      const lamport = await cmdPush();
      await api(`/land/jobs/${job.id}/done`, { method: 'POST', body: { lamport: lamport ?? readState().lamport } });
      log(`✔ ${job.survey_uid} done`);
      if (!ok) { log('stopping the watcher after a WAF block.'); break; }
    } catch (e) {
      try { db.close(); } catch { /* already closed */ }
      log(`✗ ${job.survey_uid}: ${e.message.split('\n')[0]}`);
      await api(`/land/jobs/${job.id}/fail`, { method: 'POST', body: { error: e.message.slice(0, 400) } }).catch(() => {});
      if (e.blocked) { log('WAF block — stopping the watcher.'); break; }
    }
  }
  await shutdown();
}

async function cmdStatus() {
  const db = openDb();
  const state = readState();

  log(`db      ${DB_PATH}${existsSync(DB_PATH) ? '' : '  (new)'}`);
  const counts = SYNC_TABLES.map((t) => [t, count(db, `SELECT COUNT(*) n FROM ${t} WHERE deleted = 0`), count(db, `SELECT COUNT(*) n FROM ${t} WHERE deleted = 1`)]);
  log('\nrows');
  for (const [t, live, dead] of counts) if (live || dead) log(`  ${t.padEnd(14)} ${String(live).padStart(6)}${dead ? `   (+${dead} tombstoned)` : ''}`);

  // ---- blobs ----
  const blobRows = db.prepare('SELECT uid, size FROM blob WHERE deleted = 0').all();
  let onDisk = 0, diskBytes = 0;
  for (const b of blobRows) if (existsSync(blobPath(b.uid))) { onDisk++; diskBytes += Number(b.size || 0); }
  log(`\nblobs   ${onDisk}/${blobRows.length} held locally (${(diskBytes / 1e6).toFixed(1)} MB) in ${BLOBS}`);
  if (onDisk < blobRows.length) log(`        ${blobRows.length - onDisk} named by an imported row — the bytes live on the phone or in R2`);

  // ---- the completeness gate ----
  const surveys = surveysWithGaps(db);
  log(`\ncompleteness — I·V·D·C = INTEGRATED · VF712 · DEEDS · IRCMS (letter = held, · = missing)`);
  let complete = 0;
  let place = '';
  for (const s of surveys) {
    if (s.place_id !== place) { place = s.place_id; log(`  ${place}`); }
    const strip = RECORD_TYPES.map((t, i) => (s.have.has(t) ? 'IVDC'[i] : '·')).join(' ');
    if (!s.missing.length) complete++;
    log(`    ${s.token.padEnd(12)} ${strip}   ${s.missing.length ? `missing ${s.missing.join(', ')}` : 'complete'}${s.place ? '' : '   [provisional place — not fetchable]'}`);
  }
  log(`\n  ${complete}/${surveys.length} survey(s) complete`);

  // ---- sync ----
  const upto = DB.maxUpdatedAt(db);
  const pending = SYNC_TABLES.reduce((n, t) => n + count(db, `SELECT COUNT(*) n FROM ${t} WHERE updated_at > ?`, state.watermark), 0);
  log(`\nsync    device ${state.device}   lamport ${state.lamport}   watermark ${state.watermark}${upto > state.watermark ? `  (max ${upto})` : ''}`);
  log(`        ${pending} row(s) not yet pushed${pending ? ' — run  node packages/sync/land.mjs push' : ''}`);
  log(`        fingerprint ${DB.fingerprint(db).slice(0, 16)}…`);

  // Remote state is a courtesy: `status` must work with no network and no token, so this can
  // never be the thing that makes it exit non-zero.
  if (!tokenSoft()) log('queue   (no device token — set $LAND_TOKEN to see the queue)');
  else {
    try {
      const { body } = await api('/land/jobs?state=pending');
      log(`queue   ${body.jobs.length} pending job(s) on ${API}/land`);
    } catch (e) { log(`queue   (not read: ${e.message.split('\n')[0]})`); }
  }

  db.close();
}

// ---------------------------------------------------------------------------

try {
  switch (CMD) {
    case 'init': cmdInit(); break;
    case 'import': cmdImport(POSITIONAL[0]); break;
    case 'add': cmdAdd(POSITIONAL[0]); break;
    case 'fetch': await cmdFetch(); break;
    case 'push': await cmdPush(); break;
    case 'watch': await cmdWatch(); break;
    case 'status': await cmdStatus(); break;
    default:
      // The usage block is the header comment, so there is exactly one copy of it to keep true.
      log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n')
        .filter((l) => l.startsWith('//   node packages/sync/land.mjs'))
        .map((l) => l.slice(2)).join('\n'));
      process.exit(['help', '--help', '-h'].includes(CMD) ? 0 : 1);
  }
} catch (e) {
  await shutdown();
  die(e.stack || e.message);
}
