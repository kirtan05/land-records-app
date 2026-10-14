// Live AnyRoR Rural driver for run-village-oldnew.mjs / run-village-mutations.mjs. Generalised
// from run-village-anyror.mjs (which is left untouched because a live loop re-launches it):
// headed persistent Chrome on ONE profile, cascade once per session, Back + reload to get the
// form back, CNN captcha read from the DOM (never re-fetched), 300–600 ms floor after every page
// change, at most 3 captcha tries per target, a WAF block page throws { blocked: true }.
//
// UNTESTED against the live site: types 5 and 7 had not been opened when this was written.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TYPE_TEXT } from '../../../anyror/rural-pages.mjs';

export const ANYROR_URL = process.env.ANYROR_URL || 'https://anyror.gujarat.gov.in/LandRecordRural.aspx/1000';
const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(ANYROR_URL);   // test mimic only
const ANSWER_DIALOG = /નોંધ|રેકર્ડ|મળેલ નથી|મામલતદાર|હકપત્રક|કમ્પ્યૂટરાઇઝડ|ઉપલબ્ધ નથી|પ્રમોલગેશન/;
const FORM_RE = /LandRecordRural\.aspx/i;
const MAX_CAPTCHA_TRIES = 3;
const SEL = {
  type: '#ContentPlaceHolder1_drpLandRecord', district: '#ContentPlaceHolder1_ddlDistrict',
  taluka: '#ContentPlaceHolder1_ddlTaluka', village: '#ContentPlaceHolder1_ddlVillage',
  captchaImg: '#ContentPlaceHolder1_i_captcha_1',
  captcha: '#ContentPlaceHolder1_txt_captcha_1, #ContentPlaceHolder1_txtCaptcha_1, input[id*="captcha" i][type="text"]',
  go: '#ContentPlaceHolder1_btnGo',
};

export function liveSite({ root, profileDir, type, codes, dry, log = console.log }) {
  let ctx = null, page = null, py = null, solveFn = null, lastDialog = '';
  let docFromGo = false, submitFromGo = false, lastSubmitRedirected = false, needFresh = true;
  const used = new Set();
  const stats = { cascade: 0, reuse: 0, back: 0, reload: 0, refresh: 0 };
  const blocked = () => Object.assign(new Error('WAF block page'), { blocked: true });
  const isGo = (r) => r.method() === 'POST' && /ContentPlaceHolder1(%24|\$)btnGo=/.test(r.postData() || '');

  function solver() {
    if (solveFn) return solveFn;
    if (process.env.ANYROR_SOLVER_STUB && LOCAL) return (solveFn = async () => ({ text: process.env.ANYROR_SOLVER_STUB, conf: 1 }));
    const PY = join(root, 'packages/captcha/.venv/bin/python'), INFER = join(root, 'packages/captcha/pipeline/infer.py');
    for (const p of [PY, INFER, join(root, 'packages/captcha/model/anyror_cnn_real.onnx')]) if (!existsSync(p)) throw new Error(`missing: ${p}`);
    py = spawn(PY, [INFER, '--serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const q = [];
    createInterface({ input: py.stdout }).on('line', (l) => q.shift()?.(l));
    py.on('exit', (c) => { while (q.length) q.shift()(`ERR\tsolver exited ${c}`); });
    solveFn = (b64) => Promise.race([new Promise((r) => { q.push(r); py.stdin.write(`b64:${b64}\n`); }), new Promise((r) => setTimeout(() => r('ERR\ttimeout'), 25000))])
      .then((l) => { const [text, conf] = String(l).split('\t'); if (text === 'ERR') throw new Error(`captcha solver: ${conf}`); return { text, conf: +conf }; });
    return solveFn;
  }
  async function browser() {
    if (page) return page;
    ctx = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome', headless: LOCAL && process.env.ANYROR_HEADLESS === '1', viewport: null,
      args: ['--window-size=1400,1000', '--window-position=0,0', '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble'],
    });
    page = ctx.pages()[0] || (await ctx.newPage());
    page.on('dialog', async (d) => { lastDialog = d.message(); await d.dismiss().catch(() => {}); });
    page.on('request', (r) => {
      try { if (!r.isNavigationRequest() || r.frame() !== page.mainFrame()) return; } catch { return; }
      docFromGo = isGo(r);
      const from = r.redirectedFrom();
      if (from && !FORM_RE.test(r.url()) && isGo(from)) lastSubmitRedirected = true;
    });
    return page;
  }
  const settle = () => page.waitForTimeout(300 + Math.floor(Math.random() * 300));
  const isBlocked = () => page.evaluate(() => /blocked|fortiweb|attack|denied/i.test(document.title + ' ' + (document.body?.innerText || '').slice(0, 400))).catch(() => false);
  async function postback(action, cond, condArg, timeout = 45000) {
    const nav = page.waitForEvent('framenavigated', { predicate: (f) => f === page.mainFrame(), timeout })
      .then(() => page.waitForLoadState('domcontentloaded', { timeout: 45000 }), () => null);
    await action().catch(() => {});
    await nav;
    if (await isBlocked()) throw blocked();
    if (cond) await page.waitForFunction(cond, condArg, { timeout: 30000 });
    await settle();
  }
  /** Select an option; if the select posts back, wait for the new document (6 s grace otherwise). */
  async function selectMaybePostback(sel, value) {
    await postback(() => page.selectOption(sel, value), null, null, 6000);
  }
  const valueIs = ([sel, v, next]) => document.querySelector(sel)?.value === v && (!next || document.querySelector(next)?.options.length > 1);
  async function cascade() {
    await browser();
    await page.goto(ANYROR_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (await isBlocked()) throw blocked();
    await settle();
    const text = await page.$eval(`${SEL.type} option[value="${type}"]`, (o) => o.textContent).catch(() => '');
    if (TYPE_TEXT[type] && !TYPE_TEXT[type].test(text)) throw Object.assign(new Error(`record type ${type} is now "${text}" — refusing`), { layout: true });
    for (const [sel, v, next] of [[SEL.type, type, SEL.district], [SEL.district, codes.district, SEL.taluka], [SEL.taluka, codes.taluka, SEL.village], [SEL.village, codes.village, null]]) {
      if (await page.evaluate(valueIs, [sel, v, next]).catch(() => false)) continue;
      await postback(() => page.selectOption(sel, v), valueIs, [sel, v, next]);
    }
    stats.cascade++;
    needFresh = false;
  }
  const captchaB64 = () => page.evaluate((s) => { const m = (document.querySelector(s)?.src || '').match(/^data:image\/\w+;base64,(.+)$/); return m ? m[1] : ''; }, SEL.captchaImg).catch(() => '');
  async function formReady() {
    if (!FORM_RE.test(page.url())) return false;
    const ok = await page.evaluate(([S, t, c]) => { const v = (s) => document.querySelector(s)?.value; return v(S.type) === t && v(S.district) === c.district && v(S.taluka) === c.taluka && v(S.village) === c.village && !!document.querySelector(S.go); }, [SEL, type, codes]).catch(() => false);
    if (!ok) return false;
    const b = await captchaB64();
    return b ? (used.has(b) ? 'stale' : true) : false;
  }
  async function refreshCaptcha() {
    const before = await captchaB64();
    await postback(() => page.evaluate(() => { try { __doPostBack('ctl00$ContentPlaceHolder1$lb_refresh_1', ''); } catch { /* */ } }),
      ([s, b]) => { const m = (document.querySelector(s)?.src || '').match(/^data:image\/\w+;base64,(.+)$/); return !!m && m[1] !== b; }, [SEL.captchaImg, before]);
  }
  async function ensureForm() {
    await browser();
    if (needFresh) { await cascade(); return 'cascade'; }
    let r = await formReady();
    if (r === true && docFromGo) r = 'stale';
    if (r === true) { stats.reuse++; return 'reuse'; }
    if (!FORM_RE.test(page.url()) && lastSubmitRedirected && !submitFromGo) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForURL((u) => FORM_RE.test(u.href) || /^chrome-error:/.test(u.href), { timeout: 10000 }).catch(() => {});
      if (await isBlocked()) throw blocked();
      r = await formReady();
      if (r === true) { await settle(); stats.back++; return 'back'; }
      if (/^chrome-error:/.test(page.url())) {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        if (await isBlocked()) throw blocked();
        r = await formReady();
        if (r === true) { await settle(); stats.reload++; return 'reload'; }
      }
    }
    if (r === 'stale') {
      try { await refreshCaptcha(); if ((await formReady()) === true) { stats.refresh++; return 'refresh'; } } catch (e) { if (e.blocked) throw e; }
    }
    await cascade();
    return 'cascade';
  }
  async function outcome(navs) {
    const t0 = Date.now();
    let at = 0;
    while (Date.now() - t0 < 90000) {
      await page.waitForTimeout(200);
      if (!FORM_RE.test(page.url()) && navs() > 0) { await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {}); return 'away'; }
      const landed = navs() > 0 && await page.evaluate(() => document.readyState !== 'loading').catch(() => false);
      if (landed || (navs() === 0 && lastDialog)) {
        at ||= Date.now();
        if ((lastDialog && Date.now() - at > 600) || Date.now() - at > 3000) return lastDialog ? 'dialog' : 'form';
      }
    }
    return 'timeout';
  }

  return {
    mock: false,
    stats,
    /** The form after the cascade (and the type's controls), as HTML. */
    async open() { await ensureForm(); if (await isBlocked()) throw blocked(); return page.content(); },
    /**
     * Fill the target with `apply(page, helpers)`, solve, submit. Returns
     * { kind: 'result'|'answered'|'rejected'|'dry', html?, dialog?, tries, form }.
     */
    async submit(key, apply) {
      const form = await ensureForm();
      await apply(page, { selectMaybePostback, settle });
      const solve = solver();
      const tries = [];
      for (let t = 1; t <= MAX_CAPTCHA_TRIES; t++) {
        const b64 = await captchaB64();
        if (!b64) throw new Error('no captcha image on page');
        const { text, conf } = await solve(b64);
        tries.push(`${text}@${conf.toFixed(2)}`);
        if (dry) return { kind: 'dry', tries, form, html: await page.content() };
        lastDialog = ''; lastSubmitRedirected = false; submitFromGo = docFromGo;
        await page.fill(SEL.captcha, text);
        await settle();
        used.add(b64); if (used.size > 20) used.delete(used.values().next().value);
        let navs = 0;
        const onNav = (f) => { if (f === page.mainFrame()) navs++; };
        page.on('framenavigated', onNav);
        let o;
        try { await page.click(SEL.go, { noWaitAfter: true, timeout: 20000 }); o = await outcome(() => navs); }
        finally { page.off('framenavigated', onNav); }
        if (await isBlocked()) throw blocked();
        if (o === 'away' || o === 'form') return { kind: 'result', html: await page.content(), tries, form, url: page.url() };
        if (lastDialog && ANSWER_DIALOG.test(lastDialog)) return { kind: 'answered', dialog: lastDialog.replace(/\s+/g, ' ').trim().slice(0, 300), tries, form };
        log(`    captcha try ${t} rejected${lastDialog ? ` ("${lastDialog.slice(0, 60)}")` : ''}`);
        await page.waitForTimeout(1500 + Math.floor(Math.random() * 750));
        await refreshCaptcha();
        await apply(page, { selectMaybePostback, settle });
      }
      return { kind: 'rejected', tries, form };
    },
    /** GridView page N of the result now on screen. */
    async page(_key, target, n) {
      await postback(() => page.evaluate(([t, a]) => __doPostBack(t, a), [target, `Page$${n}`]), () => document.readyState !== 'loading');
      return page.content();
    },
    markStale() { needFresh = true; },
    async isBlocked() { return page ? isBlocked() : false; },
    async pause(ms) { if (page) await page.waitForTimeout(ms); else await new Promise((r) => setTimeout(r, ms)); },
    async close() { try { py?.stdin.end(); } catch { /* */ } if (ctx) await ctx.close().catch(() => {}); ctx = page = null; needFresh = true; },
  };
}
