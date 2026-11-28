// AnyRoR Rural record type 7, "ENTRY LIST BY MONTH-YEAR" (વર્ષ અને મહિના મુજબ નોંધોની વિગત): the
// village's mutation entries per month. Meant to run monthly; each run re-reads the last few
// months (entries change status after they appear) and --diff prints what is new or changed.
//
//   node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --dry                 # cascade + solve, never submit
//   node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --diff                # last 3 months incl. this one
//   node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --months=2025-10..2026-09
//   node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --diff-only           # no browser
//   node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --status
//   --mock=<dir> --out=<dir>   offline, from saved pages (form.html, result-YYYY-MM.html, .pN.html)
//
// Output: output/<Name>_mutations/<YYYY-MM>.json {entries: [{entry_no, date, kind, status, surveys,
// parties, cells}]}; a superseded version moves to _history/<YYYY-MM>@<fetched_at>.json; pages as
// served in pages/. State: output/_village-state/mutations-<Name>.json. A month fetched within
// --fresh-hours (72) is not fetched again unless --refetch, so a run cut by a WAF block resumes.
//
// Parties: printed only if the month list shows them. If it does not, they are in record type 4
// (135-D notice) or 3 (VF-6 entry) per entry; that follow-up is not built.
//
// Same guard and exit codes as run-village-oldnew.mjs: 2 busy · 3 WAF · 4 errors · 5 layout unknown.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { REPO } from '../../core/repo-root.mjs';
import { surveyToken } from '../../core/identity.mjs';
import { RURAL_TYPES, typeControls, yearMonthControls, yearOption, monthOption, parseEntryList, isBlockedHtml } from '../../anyror/rural-pages.mjs';
import { arg, flag, ts, writeJsonAtomic, resolveVillage, busyReasons, mockSite } from './lib/village-common.mjs';

const TYPE = RURAL_TYPES.ENTRY_LIST_MONTH;
const OUT = arg('out', join(REPO, 'output'));
const MOCK = arg('mock', '');
const DRY = flag('dry');
const MAX = Math.max(0, +arg('max', 24) || 0);
const FRESH_H = +arg('fresh-hours', 72);
const PROFILE = join(REPO, arg('profile', '.chrome-profile-anyror-auto'));
const V = resolveVillage(REPO);
const DIR = join(OUT, `${V.name}_mutations`);
const HIST = join(DIR, '_history');
const PAGES = join(DIR, 'pages');
const STATE = join(OUT, '_village-state', `mutations-${V.name}.json`);
const LOG = join(OUT, `village-mutations-${V.name}.log`);
const log = (...a) => console.log(...a);

function monthRange(spec, now = new Date()) {
  const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`;
  let a, b;
  if (spec) { [a, b = a] = spec.split('..'); }
  else { const d = new Date(now.getFullYear(), now.getMonth() - 2, 1); a = ym(d.getFullYear(), d.getMonth() + 1); b = ym(now.getFullYear(), now.getMonth() + 1); }
  if (!/^\d{4}-\d\d$/.test(a) || !/^\d{4}-\d\d$/.test(b) || a > b) throw new Error(`bad --months: ${spec}`);
  const out = [];
  for (let [y, m] = a.split('-').map(Number); ym(y, m) <= b; m === 12 ? (y++, m = 1) : m++) out.push(ym(y, m));
  return out;
}
const MONTHS = monthRange(arg('months', arg('month', '')) || '');

/** new / changed / removed entries between two month files (by entry_no). */
function diffMonth(prev, cur) {
  const key = (e) => JSON.stringify([e.date, e.kind, e.status, e.surveys, e.parties]);
  const p = new Map((prev?.entries || []).map((e) => [e.entry_no, e]));
  const c = new Map((cur?.entries || []).map((e) => [e.entry_no, e]));
  return {
    added: [...c.values()].filter((e) => !p.has(e.entry_no)),
    changed: [...c.values()].filter((e) => p.has(e.entry_no) && key(p.get(e.entry_no)) !== key(e)).map((e) => ({ before: p.get(e.entry_no), after: e })),
    removed: [...p.values()].filter((e) => !c.has(e.entry_no)),
  };
}
function latestHistory(m) {
  if (!existsSync(HIST)) return null;
  const f = readdirSync(HIST).filter((x) => x.startsWith(`${m}@`)).sort().pop();
  return f ? JSON.parse(readFileSync(join(HIST, f), 'utf8')) : null;
}
function printDiff(months) {
  for (const m of months) {
    const f = join(DIR, `${m}.json`);
    if (!existsSync(f)) { log(`${m}: not fetched`); continue; }
    const cur = JSON.parse(readFileSync(f, 'utf8')), prev = latestHistory(m);
    if (!prev) { log(`${m}: first fetch, ${cur.entries.length} entries (nothing to diff against)`); continue; }
    const d = diffMonth(prev, cur);
    log(`${m}: ${d.added.length} new, ${d.changed.length} changed, ${d.removed.length} gone (vs ${prev.fetched_at})`);
    const show = (e) => `નોંધ ${e.entry_no_raw || e.entry_no} | ${e.date} | ${e.kind} | ${e.status} | ${e.surveys.join(', ')}${e.parties?.length ? ` | ${e.parties.join('; ')}` : ''}`;
    for (const e of d.added) log(`  + ${show(e)}`);
    for (const { before, after } of d.changed) log(`  ~ ${show(after)}\n      was: ${show(before)}`);
    for (const e of d.removed) log(`  - ${show(e)}`);
  }
}

const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { name: V.name, codes: V, type: TYPE, months: {} });
if (flag('status')) { log(existsSync(STATE) ? JSON.stringify(load().months, null, 1) : `no state yet: ${STATE}`); process.exit(0); }
if (flag('diff-only')) { printDiff(MONTHS); process.exit(0); }

if (!MOCK) {
  const why = busyReasons({ outDir: OUT, profileDir: PROFILE });
  if (why.length) { log(`refusing to start — the AnyRoR profile is in use:\n  ${why.join('\n  ')}`); process.exit(2); }
}
const site = MOCK ? mockSite(MOCK) : (await import('./lib/anyror-live.mjs')).liveSite({ root: REPO, profileDir: PROFILE, type: TYPE, codes: V, dry: DRY, log });
const page = (name, html) => { mkdirSync(PAGES, { recursive: true }); writeFileSync(join(PAGES, name), html); };
const line = (...f) => { mkdirSync(OUT, { recursive: true }); writeFileSync(LOG, [ts(), ...f].join('\t') + '\n', { flag: 'a' }); };

function writeMonth(m, data) {
  const f = join(DIR, `${m}.json`);
  if (existsSync(f)) {
    const old = JSON.parse(readFileSync(f, 'utf8'));
    const d = diffMonth(old, data);
    if (!d.added.length && !d.changed.length && !d.removed.length) { writeJsonAtomic(f, { ...data, unchanged_since: old.unchanged_since || old.fetched_at }); return; }
    mkdirSync(HIST, { recursive: true });
    renameSync(f, join(HIST, `${m}@${old.fetched_at.replace(/[:.]/g, '-')}.json`));
  }
  writeJsonAtomic(f, data);
}

let code = 0;
const st = load();
try {
  const now = Date.now();
  const todo = MONTHS.filter((m) => flag('refetch') || !st.months[m]?.fetched_at || now - Date.parse(st.months[m].fetched_at) > FRESH_H * 3600e3).slice(0, MAX);
  log(`${V.name} ${V.district}/${V.taluka}/${V.village}, type ${TYPE}: months ${MONTHS[0]}..${MONTHS.at(-1)}, to fetch ${todo.length}${DRY ? '  [DRY: solve, never submit]' : ''}`);
  if (todo.length) {
    const form = await site.open();
    page('form.html', form);
    const ctl = typeControls(form);
    log(`controls ${JSON.stringify({ selects: ctl.selects.map((s) => `${s.id}(${s.options.length})`), inputs: ctl.inputs.map((i) => i.id) })}`);
    const ym = yearMonthControls(ctl);
    if (!ym) { log('LAYOUT UNKNOWN: no year + month selects after the village — see pages/form.html'); line('-', 'layout', 'no year/month'); code = 5; }
    let errors = 0;
    for (let i = 0; !code && i < todo.length; i++) {
      const m = todo[i], [y, mo] = m.split('-').map(Number);
      log(`[${i + 1}/${todo.length}] ${m}`);
      try {
        const yo = yearOption(ym.year, y), mopt = monthOption(ym.month, mo);
        if (!yo || !mopt) { log(`    ${m} not offered by the form (year options: ${ym.year.options.map((o) => o.text).join(' ')})`); st.months[m] = { status: 'not-offered', at: ts() }; continue; }
        const r = await site.submit(m, async (p, h) => {
          await h.selectMaybePostback(`#${ym.year.id}`, yo.value);
          await h.selectMaybePostback(`#${ym.month.id}`, mopt.value);
        });
        const at = ts();
        if (r.kind === 'dry') { log(`    dry: solve ${r.tries.join(',')} form=${r.form}`); page(`dry-${m}.html`, r.html); line(m, 'dry'); }
        else if (r.kind === 'result') {
          if (isBlockedHtml(r.html)) throw Object.assign(new Error('WAF block page'), { blocked: true });
          page(`${m}.html`, r.html);
          let p;
          try { p = parseEntryList(r.html); } catch (e) { if (!e.layout) throw e; log(`    LAYOUT UNKNOWN: ${e.message} ${JSON.stringify(e.detail)}`); line(m, 'layout', e.message); code = 5; break; }
          const entries = [...p.entries];
          const seen = new Set([1]);
          for (let next = p.pager.find((x) => !seen.has(x.page)); next; next = p.pager.find((x) => !seen.has(x.page))) {
            seen.add(next.page);
            const html = await site.page(m, next.target, next.page);
            page(`${m}.p${next.page}.html`, html);
            p = parseEntryList(html);
            entries.push(...p.entries);
          }
          for (const e of entries) e.surveys = e.surveys.map((raw) => ({ raw, token: surveyToken(raw) }));
          writeMonth(m, { place: V, month: m, source: `AnyRoR LandRecordRural record type ${TYPE} (ENTRY LIST BY MONTH-YEAR)`, headers: p.headers, pages: seen.size, count: entries.length, entries, fetched_at: at });
          st.months[m] = { status: 'done', fetched_at: at, count: entries.length, pages: seen.size };
          log(`    → ${entries.length} entries${seen.size > 1 ? ` over ${seen.size} pages` : ''}`); line(m, 'done', entries.length);
          errors = 0;
        } else if (r.kind === 'answered') {
          // e.g. "no entries for this month" — a fact about the month, kept as an empty list with the site's words.
          writeMonth(m, { place: V, month: m, source: `AnyRoR record type ${TYPE}`, count: 0, entries: [], site_said: r.dialog, fetched_at: at });
          st.months[m] = { status: 'done', fetched_at: at, count: 0, site_said: r.dialog };
          log(`    site answered: ${r.dialog}`); line(m, 'answered', r.dialog); errors = 0;
        } else { st.months[m] = { ...st.months[m], status: 'failed', why: 'captcha rejected 3x', at }; line(m, 'failed'); errors++; }
      } catch (e) {
        if (e.blocked || (await site.isBlocked?.())) { log('WAF BLOCK — stopping. Do not retry; wait it out.'); line(m, 'waf-block'); code = 3; break; }
        if (e.layout) { log(`LAYOUT: ${e.message}`); code = 5; break; }
        site.markStale?.();
        log(`    ERROR: ${e.message.split('\n')[0]}`);
        st.months[m] = { ...st.months[m], status: 'failed', why: e.message.split('\n')[0].slice(0, 200), at: ts() };
        line(m, 'error', e.message.split('\n')[0].slice(0, 200));
        if (++errors >= 5) { code = 4; break; }
      } finally { if (!DRY) writeJsonAtomic(STATE, { ...st, updated_at: ts() }); }
      if (i < todo.length - 1 && !site.mock) await site.pause(4000 + Math.floor(Math.random() * 3000));
    }
  }
  if (flag('diff') && !DRY) printDiff(MONTHS);
} catch (e) {
  if (e.blocked) { log('WAF BLOCK — stopping. Do not retry; wait it out.'); code = 3; }
  else if (e.layout) { log(`LAYOUT: ${e.message}`); code = 5; }
  else { console.error(e.stack || e.message); code = 1; }
}
await site.close();
process.exit(code);
