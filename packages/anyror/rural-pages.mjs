// Pure HTML parsers for AnyRoR LandRecordRural.aspx pages. No browser: the live runners save
// page.content() and parse it here, the --mock runs parse saved files, so both take one path.
//
// Record-type values are from the saved Rural page of 2026-10-14 (#ContentPlaceHolder1_drpLandRecord).
// There is NO new-to-old option; invert old-to-new rows instead.
//
// Result layouts for types 5 and 7 have NOT been seen yet. The parsers map columns by header
// keywords and throw a LayoutError instead of guessing when a required column is missing.

export const RURAL_TYPES = Object.freeze({
  OLD_TO_NEW: '5',        // NEW SURVEY NO FROM OLD FOR PROMULGATED VILLAGE
  ENTRY_LIST_MONTH: '7',  // ENTRY LIST BY MONTH-YEAR
  NOTICE_135D: '4',       // 135-D NOTICE FOR MUTATION
  VF6_ENTRY: '3',         // VF-6 ENTRY DETAILS
  INTEGRATED: '8',
});
/** What the option text must look like before a runner selects it (guards against renumbering). */
export const TYPE_TEXT = Object.freeze({
  '5': /PROMULGATED|જુના સરવે નંબર પરથી નવો/i,
  '7': /ENTRY LIST BY MONTH|વર્ષ અને મહિના/i,
  '4': /135-D/i,
});

export class LayoutError extends Error {
  constructor(msg, detail = {}) { super(msg); this.layout = true; this.detail = detail; }
}

// ---------------------------------------------------------------- tiny DOM
const VOID = new Set(['br', 'img', 'input', 'meta', 'link', 'hr', 'col', 'area', 'base', 'source', 'wbr']);
const ENT = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
export const decode = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return ENT[e.toLowerCase()] ?? m;
});

export function parseHtml(html) {
  const src = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  let cur = root;
  const re = /<(\/?)([a-zA-Z][\w:-]*)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[4] !== undefined) { cur.children.push({ text: decode(m[4]) }); continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) {
      let n = cur;
      while (n && n.tag !== tag) n = n.parent;
      if (n && n.parent) cur = n.parent;
      continue;
    }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    const el = { tag, attrs, children: [], parent: cur };
    cur.children.push(el);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) cur = el;
  }
  return root;
}
export function* walk(n) { for (const c of n.children || []) { if (c.tag) { yield c; yield* walk(c); } } }
export const byId = (root, id) => { for (const e of walk(root)) if (e.attrs.id === id) return e; return null; };
export const all = (root, tag) => [...walk(root)].filter((e) => e.tag === tag);
/** Visible text; <br> and block ends become newlines; lines trimmed, blanks dropped. */
export function textOf(n) {
  let out = '';
  const rec = (x) => {
    if (x.text !== undefined) { out += x.text; return; }
    if (x.tag === 'br') { out += '\n'; return; }
    for (const c of x.children) rec(c);
    if (/^(p|div|tr|li)$/.test(x.tag)) out += '\n';
  };
  rec(n);
  return out.replace(/ /g, ' ').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

// ---------------------------------------------------------------- forms
export function selects(html) {
  const root = typeof html === 'string' ? parseHtml(html) : html;
  return all(root, 'select').map((s) => ({
    id: s.attrs.id || '', name: s.attrs.name || '', onchange: s.attrs.onchange || '',
    options: all(s, 'option').map((o) => ({ value: o.attrs.value ?? textOf(o), text: textOf(o), raw: o.children.map((c) => c.text ?? '').join(''), selected: 'selected' in o.attrs })),
  }));
}
export const recordTypes = (html) => (selects(html).find((s) => s.id === 'ContentPlaceHolder1_drpLandRecord')?.options || [])
  .filter((o) => o.value !== '0');

const CASCADE_IDS = /drpLandRecord|ddlDistrict|ddlTaluka|ddlVillage/;
/** Controls the selected record type added to the form (inside divSurvayno_khatano, else anywhere but the cascade/captcha). */
export function typeControls(html) {
  const root = parseHtml(html);
  const box = byId(root, 'ContentPlaceHolder1_divSurvayno_khatano') || root;
  const sel = selects(box).filter((s) => !CASCADE_IDS.test(s.id));
  const inputs = all(box, 'input').filter((i) => /^(text|number|)$/i.test(i.attrs.type || '') && !/captcha/i.test(i.attrs.id || ''))
    .map((i) => ({ id: i.attrs.id || '', name: i.attrs.name || '', type: i.attrs.type || 'text' }));
  return { selects: sel, inputs };
}
const realOptions = (s) => s.options.filter((o) => o.value && o.value !== '0' && o.value !== '-1' && !/પસંદ|select/i.test(o.text));

const GU_DIGIT = (s) => String(s).replace(/[૦-૯]/g, (c) => String(c.charCodeAt(0) - 0x0ae6));
const MONTHS = [
  [/^0?1$|jan|જાન્યુ/i], [/^0?2$|feb|ફેબ્રુ/i], [/^0?3$|mar|માર્ચ/i], [/^0?4$|apr|એપ્રિ/i], [/^0?5$|may|^મે$/i], [/^0?6$|jun|જૂન|જુન/i],
  [/^0?7$|jul|જુલા/i], [/^0?8$|aug|ઓગ/i], [/^0?9$|sep|સપ્ટે/i], [/^10$|oct|ઓક્ટો|ઓકટો/i], [/^11$|nov|નવે/i], [/^12$|dec|ડિસે/i],
];
/** Which of the type's selects is the year and which the month. Null when it cannot tell. */
export function yearMonthControls(controls) {
  const isYear = (s) => { const o = realOptions(s); return o.length > 0 && o.every((x) => /^(19|20)\d\d$/.test(GU_DIGIT(x.text).trim()) || /^(19|20)\d\d$/.test(x.value)); };
  const isMonth = (s) => { const o = realOptions(s); return o.length === 12 && o.every((x, i) => MONTHS[i][0].test(GU_DIGIT(x.text).trim()) || MONTHS[i][0].test(x.value)); };
  const year = controls.selects.find(isYear), month = controls.selects.find(isMonth);
  return year && month ? { year, month } : null;
}
export function yearOption(sel, yyyy) { return realOptions(sel).find((o) => o.value === String(yyyy) || GU_DIGIT(o.text).trim() === String(yyyy)) || null; }
export function monthOption(sel, mm) { const o = realOptions(sel); return o.length === 12 ? o[mm - 1] : null; }
export const surveyOptions = (sel) => realOptions(sel);

// ---------------------------------------------------------------- tables
/** Every <table>, rows as cell texts; nested tables stay out of their parent's cells' rows. */
export function tables(html) {
  const root = typeof html === 'string' ? parseHtml(html) : html;
  return all(root, 'table').map((t) => {
    const rows = [];
    const visit = (n) => { for (const c of n.children || []) { if (!c.tag) continue; if (c.tag === 'table') continue; if (c.tag === 'tr') rows.push(c); else visit(c); } };
    visit(t);
    return {
      id: t.attrs.id || '',
      rows: rows.map((r) => {
        const cells = r.children.filter((c) => c.tag === 'td' || c.tag === 'th');
        const links = [...walk(r)].filter((e) => e.tag === 'a').map((a) => a.attrs.href || '');
        return { th: cells.some((c) => c.tag === 'th'), cells: cells.map(textOf), links };
      }),
    };
  });
}
/** GridView pager links: [{target, page}] from href="javascript:__doPostBack('<target>','Page$N')". */
export function pagerOf(table) {
  const out = [];
  for (const r of table.rows) for (const h of r.links) {
    const m = h.match(/__doPostBack\('([^']+)','Page\$(\d+)'\)/);
    if (m) out.push({ target: m[1], page: +m[2] });
  }
  return out;
}
const isPagerRow = (r) => r.links.some((h) => /Page\$/.test(h));

function mapHeaders(headers, spec) {
  const map = {};
  headers.forEach((h, i) => {
    for (const [field, re] of spec) if (map[field] === undefined && re.test(h)) { map[field] = i; break; }
  });
  return map;
}
function gridFor(html, spec, required) {
  const seen = [];
  for (const t of tables(html)) {
    const hi = t.rows.findIndex((r) => r.cells.length > 1 && (r.th || r.cells.every(Boolean)));
    if (hi < 0) continue;
    const headers = t.rows[hi].cells;
    const map = mapHeaders(headers, spec);
    seen.push({ id: t.id, headers });
    if (required.every((f) => map[f] !== undefined)) {
      const body = t.rows.slice(hi + 1).filter((r) => !isPagerRow(r) && r.cells.some(Boolean));
      return { table: t, headers, map, body, pager: pagerOf(t) };
    }
  }
  throw new LayoutError(`no table with columns ${required.join(', ')}`, { tables: seen });
}
const pick = (r, map, f) => (map[f] === undefined ? '' : r.cells[map[f]] ?? '');
const splitList = (s) => String(s).split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);

// ---------------------------------------------------------------- type 5: old -> new
const OLDNEW_SPEC = [
  ['old_survey', /જુન|જૂન|old/i],
  ['new_survey', /નવ[ોાીુ]|new/i],
  ['area', /ક્ષેત્રફળ|area/i],
  ['remarks', /રીમાર્ક|રિમાર્ક|શેરો|remark/i],
];
/**
 * Rows of {old_survey, new_survey, area, remarks, cells}. `queried` (the old survey the form
 * was submitted with) fills old_survey when the result only lists new numbers.
 */
export function parseOldNew(html, { queried } = {}) {
  let g;
  try { g = gridFor(html, OLDNEW_SPEC, ['old_survey', 'new_survey']); }
  catch (e) { if (!queried) throw e; g = gridFor(html, OLDNEW_SPEC, ['new_survey']); }
  const rows = [];
  for (const r of g.body) {
    const news = splitList(pick(r, g.map, 'new_survey'));
    const old = pick(r, g.map, 'old_survey') || queried || '';
    for (const n of news.length ? news : ['']) {
      if (!n) continue;
      rows.push({ old_survey: old, new_survey: n, area: pick(r, g.map, 'area') || undefined, remarks: pick(r, g.map, 'remarks') || undefined, cells: r.cells });
    }
  }
  return { rows, headers: g.headers, mapping: g.map, pager: g.pager };
}

// ---------------------------------------------------------------- type 7: entry list by month
const ENTRY_SPEC = [
  ['entry_no', /નોંધ\s*(નં|નંબર|ક્રમાંક)|entry\s*no|mutation\s*no/i],
  ['decision_date', /(પ્રમાણ|નિર્ણય|મંજૂર).*તારીખ|(certif|decision|approv).*date/i],
  ['date', /તારીખ|date/i],
  ['kind', /પ્રકાર|ફેરફારની વિગત|type|nature/i],
  ['status', /સ્થિતિ|સ્ટેટસ|status|પરિણામ|નિર્ણય/i],
  ['surveys', /સ[રર્]વે|survey/i],
  ['parties', /ખાતેદાર|પક્ષકાર|નામ|આપનાર|લેનાર|party|owner|name/i],
];
export function parseEntryList(html) {
  const g = gridFor(html, ENTRY_SPEC, ['entry_no']);
  const entries = g.body.map((r) => ({
    entry_no: GU_DIGIT(pick(r, g.map, 'entry_no')).trim(),
    entry_no_raw: pick(r, g.map, 'entry_no'),
    date: pick(r, g.map, 'date'),
    decision_date: pick(r, g.map, 'decision_date') || undefined,
    kind: pick(r, g.map, 'kind'),
    status: pick(r, g.map, 'status'),
    surveys: splitList(pick(r, g.map, 'surveys')),
    parties: pick(r, g.map, 'parties').split('\n').map((x) => x.trim()).filter(Boolean),
    cells: r.cells,
  })).filter((e) => e.entry_no);
  return { entries, headers: g.headers, mapping: g.map, pager: g.pager };
}

// ---------------------------------------------------------------- misc
export const isBlockedHtml = (html) => {
  const root = parseHtml(html);
  const title = textOf(all(root, 'title')[0] || { children: [] });
  return /blocked|fortiweb|attack|denied/i.test(title + ' ' + textOf(root).slice(0, 400));
};
