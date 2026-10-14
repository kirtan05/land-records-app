// AnyRoR Rural record type 5, "NEW SURVEY NO FROM OLD FOR PROMULGATED VILLAGE"
// (પ્રમોલગેશન થયેલ ગામ માટે જુના સરવે નંબર પરથી નવો સરવે નંબર), for every old survey of a village.
// There is no new-to-old option on the site; invert these rows for that direction.
//
//   node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --dry --max=1   # cascade + solve, never submit
//   node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --max=300
//   node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --status
//   node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --mock=<dir> --out=<dir>  # offline, saved pages
//   --old-list=<file>  old survey numbers, one per line, if the form asks for a typed number
//
// Output: output/<Name>_oldnew/oldnew_<Name>.json  rows {old_survey, new_survey, old_token, new_token,
// area?, remarks?, fetched_at}; every page as served under output/<Name>_oldnew/pages/.
// State: output/_village-state/oldnew-<Name>.json. Old survey options cached (live only) at
// data/catalog/village-surveys/oldnew-<Name>.json.
//
// Rows are what the site asserts. Identity §2: they may enter survey_link only as candidates.
//
// It refuses to start while any village loop, watchdog, AnyRoR runner or Chrome on the profile is
// alive (one profile, one session). Exit codes: 0 ok · 1 crash · 2 refused (busy) · 3 WAF block ·
// 4 five errors in a row · 5 layout unknown (page saved under pages/, parser needs work).
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../../core/repo-root.mjs';
import { surveyToken } from '../../core/identity.mjs';
import { RURAL_TYPES, typeControls, surveyOptions, parseOldNew, isBlockedHtml } from '../../anyror/rural-pages.mjs';
import { arg, flag, ts, writeJsonAtomic, resolveVillage, busyReasons, mockSite } from './lib/village-common.mjs';

const TYPE = RURAL_TYPES.OLD_TO_NEW;
const OUT = arg('out', join(REPO, 'output'));
const MOCK = arg('mock', '');
const DRY = flag('dry');
const MAX = Math.max(0, +arg('max', 300) || 0);
const PROFILE = join(REPO, arg('profile', '.chrome-profile-anyror-auto'));
const V = resolveVillage(REPO);
const DIR = join(OUT, `${V.name}_oldnew`);
const PAGES = join(DIR, 'pages');
const RESULT = join(DIR, `oldnew_${V.name}.json`);
const STATE = join(OUT, '_village-state', `oldnew-${V.name}.json`);
const CATALOG = join(REPO, 'data/catalog/village-surveys', `oldnew-${V.name}.json`);
const LOG = join(OUT, `village-oldnew-${V.name}.log`);
const MAX_SESSIONS = 3, MAX_ERRORS = 5;
const log = (...a) => console.log(...a);
const fileKey = (s) => s.replace(/[^A-Za-z0-9_-]/g, '_');

function summarize(st) {
  const c = { total: 0, done: 0, answered: 0, failed: 0, pending: 0 };
  for (const s of Object.values(st.items)) { c.total++; c[s.status] = (c[s.status] || 0) + 1; }
  c.remaining = c.pending + Object.values(st.items).filter((s) => s.status === 'failed' && (s.sessions || 0) < MAX_SESSIONS).length;
  return c;
}
const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { name: V.name, codes: V, type: TYPE, items: {} });
if (flag('status')) { log(existsSync(STATE) ? JSON.stringify(summarize(load())) : `no state yet: ${STATE}`); process.exit(0); }

if (!MOCK) {
  const why = busyReasons({ outDir: OUT, profileDir: PROFILE });
  if (why.length) { log(`refusing to start — the AnyRoR profile is in use:\n  ${why.join('\n  ')}`); process.exit(2); }
}
const site = MOCK ? mockSite(MOCK) : (await import('./lib/anyror-live.mjs')).liveSite({ root: REPO, profileDir: PROFILE, type: TYPE, codes: V, dry: DRY, log });
const save = (st) => { st.updated_at = ts(); st.summary = summarize(st); if (!DRY) writeJsonAtomic(STATE, st); };
const page = (name, html) => { mkdirSync(PAGES, { recursive: true }); writeFileSync(join(PAGES, name), html); };
const line = (...f) => { mkdirSync(OUT, { recursive: true }); writeFileSync(LOG, [ts(), ...f].join('\t') + '\n', { flag: 'a' }); };

function writeResult(st) {
  const rows = Object.values(st.items).sort((a, b) => a.pos - b.pos).flatMap((s) => s.rows || []);
  writeJsonAtomic(RESULT, {
    place: V, source: `AnyRoR LandRecordRural record type ${TYPE} (NEW SURVEY NO FROM OLD FOR PROMULGATED VILLAGE)`,
    note: 'Site-asserted mapping. Per identity §2 it may enter survey_link only as state=candidate.',
    updated_at: ts(), count: rows.length, rows,
  });
}

let code = 0;
try {
  const form = await site.open();
  page('form.html', form);
  const ctl = typeControls(form);
  log(`${V.name} ${V.district}/${V.taluka}/${V.village}, type ${TYPE}: controls ${JSON.stringify({ selects: ctl.selects.map((s) => `${s.id}(${s.options.length})`), inputs: ctl.inputs.map((i) => i.id) })}`);
  let targets, mode;
  const sel = ctl.selects.find((s) => surveyOptions(s).length);
  if (sel) {
    mode = { kind: 'select', id: sel.id };
    targets = surveyOptions(sel).map((o) => ({ raw: o.raw || o.text, value: o.value }));
    if (!MOCK && !DRY) writeJsonAtomic(CATALOG, { place: V, type: TYPE, control: sel.id, read_at: ts(), count: targets.length, options: targets });
  } else if (ctl.inputs.length && arg('old-list')) {
    mode = { kind: 'input', id: ctl.inputs[0].id };
    targets = readFileSync(arg('old-list'), 'utf8').split('\n').map((x) => x.trim()).filter(Boolean).map((raw) => ({ raw, value: raw }));
  } else {
    const msg = ctl.inputs.length ? 'the form wants a typed old survey number: pass --old-list=<file>'
      : 'no old-survey control after the village (not a promulgated village, or an unknown layout) — see pages/form.html';
    log(msg); line('-', '-', 'layout', msg);
    code = ctl.inputs.length ? 1 : 5;
    throw Object.assign(new Error(msg), { quiet: true });
  }
  const st = load();
  targets.forEach((t, i) => {
    const tok = surveyToken(t.raw);
    if (!st.items[tok]) st.items[tok] = { raw: t.raw, value: t.value, pos: i, status: 'pending', sessions: 0 };
  });
  save(st);
  const todo = Object.entries(st.items).map(([token, s]) => ({ token, ...s })).sort((a, b) => a.pos - b.pos)
    .filter((s) => s.status === 'pending' || (s.status === 'failed' && (s.sessions || 0) < MAX_SESSIONS)).slice(0, MAX);
  log(`${targets.length} old surveys via ${mode.kind} ${mode.id}; this session ${todo.length}${DRY ? '  [DRY: solve, never submit]' : ''}`);

  let errors = 0;
  for (let i = 0; i < todo.length; i++) {
    const s = todo[i], rec = st.items[s.token], t0 = Date.now();
    log(`[${i + 1}/${todo.length}] ${s.raw.replace(/~~/g, '').trim()} (${s.token})`);
    try {
      const r = await site.submit(s.value, async (p, h) => {
        if (mode.kind === 'select') await h.selectMaybePostback(`#${mode.id}`, s.value);
        else await p.fill(`#${mode.id}`, s.value);
      });
      if (r.kind === 'dry') { log(`    dry: solve ${r.tries.join(',')} form=${r.form}`); page(`dry-${fileKey(s.token)}.html`, r.html); line(s.token, 'dry', r.tries.join(',')); }
      else if (r.kind === 'result') {
        if (isBlockedHtml(r.html)) throw Object.assign(new Error('WAF block page'), { blocked: true });
        page(`${fileKey(s.token)}.html`, r.html);
        let parsed;
        try { parsed = parseOldNew(r.html, { queried: s.raw.replace(/~~/g, '').trim() }); }
        catch (e) { if (e.layout) { log(`    LAYOUT UNKNOWN: ${e.message} ${JSON.stringify(e.detail)}`); code = 5; line(s.token, 'layout', e.message); break; } throw e; }
        const at = ts();
        rec.rows = parsed.rows.map((x) => ({ old_survey: x.old_survey, new_survey: x.new_survey, old_token: surveyToken(x.old_survey), new_token: surveyToken(x.new_survey),
          ...(x.area ? { area: x.area } : {}), ...(x.remarks ? { remarks: x.remarks } : {}), option_value: s.value, fetched_at: at }));
        Object.assign(rec, { status: 'done', at, headers: parsed.headers });
        log(`    → ${rec.rows.length} row(s): ${rec.rows.map((x) => x.new_survey).join(', ')}`);
        line(s.token, 'done', rec.rows.length, `${((Date.now() - t0) / 1000).toFixed(1)}s`);
        errors = 0;
      } else if (r.kind === 'answered') {
        Object.assign(rec, { status: 'answered', why: r.dialog, at: ts(), rows: [] });
        log(`    site answered: ${r.dialog}`); line(s.token, 'answered', r.dialog); errors = 0;
      } else {
        Object.assign(rec, { status: 'failed', why: 'captcha rejected 3x', at: ts(), sessions: (rec.sessions || 0) + 1 });
        line(s.token, 'failed', r.tries.join(',')); errors++;
      }
    } catch (e) {
      if (e.blocked || (await site.isBlocked?.())) { log('WAF BLOCK — stopping. Do not retry; wait it out.'); line(s.token, 'waf-block'); code = 3; break; }
      if (e.layout) { log(`LAYOUT: ${e.message}`); code = 5; break; }
      site.markStale?.();
      log(`    ERROR: ${e.message.split('\n')[0]}`);
      Object.assign(rec, { status: 'failed', why: e.message.split('\n')[0].slice(0, 200), at: ts(), sessions: (rec.sessions || 0) + 1 });
      line(s.token, 'error', e.message.split('\n')[0].slice(0, 200));
      if (++errors >= MAX_ERRORS) { log('5 errors in a row — ending (exit 4)'); code = 4; break; }
    } finally { save(st); if (!DRY) writeResult(st); }
    if (i < todo.length - 1 && !site.mock) await site.pause(4000 + Math.floor(Math.random() * 3000));
  }
  log(`session over: ${JSON.stringify(summarize(st))}${site.stats ? `  form ${JSON.stringify(site.stats)}` : ''}`);
} catch (e) {
  if (!e.quiet) {
    if (e.blocked) { log('WAF BLOCK — stopping. Do not retry; wait it out.'); code = 3; }
    else if (e.layout) { log(`LAYOUT: ${e.message}`); code = 5; }
    else { console.error(e.stack || e.message); code = 1; }
  }
}
await site.close();
process.exit(code);
