// iRCMS captcha solver — DETERMINISTIC, no OCR. The site's captcha is an SVG
// (POST /return_captcha → {captcha_svg}) whose answer sits in plain <text> nodes.
// IMPORTANT: requesting a fresh captcha REGENERATES the server-side session code,
// so solve() returns the code for the captcha the server currently expects —
// solving and submitting must use the same round (don't solve twice).
export const CAPTCHA_URL = 'https://ircms.gujarat.gov.in/return_captcha';

/** In-page: fetch a fresh captcha SVG and return the answer (<text> nodes sorted by x). */
export async function solve(page) {
  return page.evaluate(async (url) => {
    const tok = document.querySelector('input[name="_token"]')?.value;
    if (!tok) return { err: 'no _token on page' };
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: '_token=' + encodeURIComponent(tok),
      });
      if (r.status === 403 || r.status === 429) return { blocked: true, err: `HTTP ${r.status}` };
      const txt = await r.text();
      let j = null;
      try { j = JSON.parse(txt); } catch { /* non-JSON */ }
      if (!j) {
        if (/blocked|fortiweb|attack|denied/i.test(txt.slice(0, 1200))) return { blocked: true, err: 'WAF block page' };
        return { err: 'non-JSON captcha response' };
      }
      const svg = j?.captcha_svg;
      if (!svg) return { err: 'no captcha_svg in response' };
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const code = Array.from(doc.querySelectorAll('text'))
        .map((t) => ({ x: +t.getAttribute('x'), ch: t.textContent }))
        .sort((a, b) => a.x - b.x)
        .map((t) => t.ch)
        .join('');
      return code ? { code } : { err: 'no <text> nodes parsed' };
    } catch (e) {
      return { connDrop: true, err: e.message || String(e) };
    }
  }, CAPTCHA_URL);
}

/**
 * Solve + fill + submit one survey search on the iRCMS ViewSurveyList page.
 * Retries a fresh captcha on "invalid" (site rotates on failure).
 * Returns {kind:'rows',rows,cases} | {kind:'norecord'} | {kind:'blocked'} | {kind:'conn_drop',err} | {kind:'error',err}.
 */
export async function searchWithAutoCaptcha(page, { maxTries = 3 } = {}) {
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const s = await solve(page);
    if (s.blocked) return { kind: 'blocked', msg: s.err };
    if (s.connDrop) return { kind: 'conn_drop', err: s.err };
    if (s.err) return { kind: 'error', err: 'solve: ' + s.err };
    const outcome = await page.evaluate(async (code) => {
      const tok = document.querySelector('input[name="_token"]')?.value;
      const q = (id) => document.querySelector(id)?.value;
      const body = new URLSearchParams({
        dist: q('#sel_district'), taluka: q('#sel_taluka'), village: q('#sel_village'),
        surveyno: q('#sel_survey_no'), captcha_code: code, _token: tok,
      });
      try {
        const r = await fetch('https://ircms.gujarat.gov.in/ViewSurveyListController', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
        });
        if (r.status === 403 || r.status === 429) return { kind: 'blocked', msg: `HTTP ${r.status}` };
        const txt = await r.text();
        let data = null;
        try { data = JSON.parse(txt); } catch { /* non-JSON */ }
        if (!data) {
          return /blocked|fortiweb|attack|denied/i.test(txt.slice(0, 1200))
            ? { kind: 'blocked', msg: 'WAF block page' }
            : { kind: 'norecord', msg: 'bad response' };
        }
        if (data.success === false) {
          const msg = data.message || 'bad response';
          return /captcha|invalid/i.test(msg) ? { kind: 'badcaptcha', msg } : { kind: 'norecord', msg };
        }
        // Parse cases directly from JSON and keep #surveylist_table tbody in sync for compatibility.
        const div = document.createElement('div');
        const strip = (h) => { div.innerHTML = h || ''; return div.textContent.replace(/\s+/g, ' ').trim(); };
        const cases = [];
        const tb = document.querySelector('#surveylist_table tbody');
        if (tb) tb.innerHTML = '';
        (Array.isArray(data) ? data : Object.values(data)).forEach((v) => {
          if (!v || !v.sr_no) return;
          div.innerHTML = v.view || '';
          const btn = div.querySelector('.view_status');
          const caseStr = strip(v.case_str);
          cases.push({
            row: cases.length,
            sr_no: String(v.sr_no),
            case_str: caseStr,
            status: (caseStr.match(/\(([^)]+)\)/) || [, ''])[1],
            office: strip(v.offname),
            dtv: strip(v.dtv),
            survey: strip(v.sno_str),
            parties: strip(v.pet_res),
            data_id: btn?.getAttribute('data-id')?.trim() || '',
            offcode: btn?.getAttribute('data-offcode')?.trim() || '',
            survno: btn?.getAttribute('data-survno') || '',
          });
          if (tb) {
            tb.insertAdjacentHTML('beforeend',
              `<tr><td>${v.sr_no}</td><td>${v.case_str}</td><td>${v.offname}</td><td>${v.dtv}</td><td>${v.sno_str}</td><td>${v.pet_res}</td><td>${v.view}</td></tr>`);
          }
        });
        return { kind: cases.length ? 'rows' : 'norecord', rows: cases.length, cases };
      } catch (e) {
        return { kind: 'conn_drop', err: e.message || String(e) };
      }
    }, s.code);
    if (outcome.kind === 'badcaptcha') { await page.waitForTimeout(400); continue; }
    return outcome;
  }
  return { kind: 'error', err: 'captcha rejected after retries' };
}
