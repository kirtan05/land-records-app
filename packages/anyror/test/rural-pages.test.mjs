import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordTypes, RURAL_TYPES, TYPE_TEXT, typeControls, parseOldNew, parseEntryList, yearMonthControls, monthOption, yearOption, LayoutError, isBlockedHtml } from '../rural-pages.mjs';

const fx = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const initial = fx('landrecordrural-initial-2026-10-14.html');

test('saved Rural page: record types 4, 5, 7 exist with the expected text; no new-to-old option', () => {
  const t = recordTypes(initial);
  for (const v of [RURAL_TYPES.OLD_TO_NEW, RURAL_TYPES.ENTRY_LIST_MONTH, RURAL_TYPES.NOTICE_135D]) {
    const o = t.find((x) => x.value === v);
    assert.ok(o, `type ${v} present`);
    assert.match(o.text, TYPE_TEXT[v]);
  }
  assert.equal(t.length, 14);
  assert.ok(!t.some((o) => /OLD FROM NEW|નવા સરવે નંબર પરથી જુનો/i.test(o.text)));
});

test('initial page has no type controls yet and is not a block page', () => {
  assert.deepEqual(typeControls(initial), { selects: [], inputs: [] });
  assert.equal(isBlockedHtml(initial), false);
  assert.equal(isBlockedHtml('<title>Web Page Blocked</title><body>FortiWeb</body>'), true);
});

test('parseOldNew splits multiple new numbers and keeps Gujarati verbatim', () => {
  const r = parseOldNew(fx('SYNTHETIC-oldnew-result.html'));
  assert.deepEqual(r.rows.map((x) => [x.old_survey, x.new_survey]), [['૧૦૧/૨', '૫૦૧'], ['૧૦૧/૨', '૫૦૨'], ['૧૦૨', '૫૦૩']]);
  assert.equal(r.rows[0].area, '૦-૫૦-૦૦');
  assert.equal(r.rows[2].remarks, 'ભાગ');
});

test('parseOldNew refuses an unknown layout instead of guessing', () => {
  assert.throws(() => parseOldNew('<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>'), LayoutError);
});

test('parseEntryList: fields, surveys, parties, pager', () => {
  const r = parseEntryList(fx('SYNTHETIC-entrylist-p1.html'));
  assert.equal(r.entries.length, 2);
  assert.deepEqual({ ...r.entries[0], cells: undefined }, {
    entry_no: '1234', entry_no_raw: '૧૨૩૪', date: '૦૫/૦૯/૨૦૨૬', decision_date: undefined, kind: 'વેચાણ', status: 'પ્રમાણિત',
    surveys: ['૧૦૧/૨', '૧૦૨'], parties: ['પક્ષ-અ', 'પક્ષ-બ'], cells: undefined,
  });
  assert.deepEqual(r.pager, [{ target: 'ctl00$ContentPlaceHolder1$gvEntry', page: 2 }]);
});

test('year/month controls recognised by their options', () => {
  const months = ['જાન્યુઆરી', 'ફેબ્રુઆરી', 'માર્ચ', 'એપ્રિલ', 'મે', 'જૂન', 'જુલાઈ', 'ઓગસ્ટ', 'સપ્ટેમ્બર', 'ઓક્ટોબર', 'નવેમ્બર', 'ડિસેમ્બર'];
  const html = `<div id="ContentPlaceHolder1_divSurvayno_khatano">
    <select id="ContentPlaceHolder1_ddlYear"><option value="0">પસંદ કરો</option><option value="2025">2025</option><option value="2026">2026</option></select>
    <select id="ContentPlaceHolder1_ddlMonth"><option value="0">પસંદ કરો</option>${months.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('')}</select></div>`;
  const ym = yearMonthControls(typeControls(html));
  assert.equal(ym.year.id, 'ContentPlaceHolder1_ddlYear');
  assert.equal(monthOption(ym.month, 9).value, '9');
  assert.equal(yearOption(ym.year, 2026).value, '2026');
});
