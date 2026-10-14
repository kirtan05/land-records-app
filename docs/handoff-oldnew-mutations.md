# Handoff: old-to-new survey and monthly mutation runners (2026-10-14)

Status: design and findings only. No runner code is committed yet. No request was made to
anyror.gujarat.gov.in while writing this (a live village loop held the only allowed profile).

## Record types found in the saved Rural page

Source: the saved `LandRecordRural.aspx` page of 2026-10-14, `#ContentPlaceHolder1_drpLandRecord`.

| value | option text | used for |
|---|---|---|
| `5` | NEW SURVEY NO FROM OLD FOR PROMULGATED VILLAGE (પ્રમોલગેશન થયેલ ગામ માટે જુના સરવે નંબર પરથી નવો સરવે નંબર) | old-to-new runner |
| `7` | ENTRY LIST BY MONTH-YEAR (વર્ષ અને મહિના મુજબ નોંધોની વિગત) | monthly mutation feed |
| `4` | 135-D NOTICE FOR MUTATION (હક્ક પત્રક ફેરફાર માટે ૧૩૫-ડી નોટીસ) | per-entry notice (parties), follow-up |
| `3` | VF-6 ENTRY DETAILS (હક્ક પત્રક ગા.ન. ૬ ની વિગતો) | per-entry detail, follow-up |

Others in the same dropdown: 13 e-CHAVDI, 15 closed survey (NA order), 11 old scanned VF-7/12,
6 old scanned VF-6, 1 VF-7, 2 VF-8A, 8 integrated, 9 revenue case, 10 khata by owner name,
16 owner details in another language.

There is **no new-to-old option** ("નવા થી જુના"). Only old-to-new exists, and only for
promulgated (re-surveyed) villages. A new-to-old table has to be built by inverting the
old-to-new rows.

## What the saved pages do not show (needed before parsers can be final)

The saved page is the initial form: no record type selected. Controls for a type are rendered
into `#ContentPlaceHolder1_divSurvayno_khatano` only after the type postback, so these are
unknown and must be captured once, after the village loop has finished:

1. Type 5 form after district/taluka/village: is the old survey a dropdown or a text box,
   and its element id. Does a non-promulgated village show an alert or an empty list?
2. Type 5 result after Get Record Detail: same URL (postback) or a redirect; table or labels;
   column headers.
3. Type 7 form after the village: ids and option values of the year and month controls,
   and whether choosing the year posts back.
4. Type 7 result: column headers (entry no, date, kind, status, surveys, parties?), and
   whether the grid pages (`Page$N` postbacks).
5. Whether parties appear in the type 7 list at all, or only in type 4 / type 3 per entry.

Captcha on this page is `#ContentPlaceHolder1_txt_captcha_1` (note the underscore), digits only.
The existing runner's fallback selector `input[id*="captcha" i][type="text"]` covers it.

## Planned design (not built yet)

- `packages/anyror/rural-pages.mjs`: pure HTML parsers (no browser) shared by live and mock
  runs; header-driven column mapping; refuse with "layout unknown" rather than guess.
- `packages/captcha/runners/run-village-oldnew.mjs` and `run-village-mutations.mjs`, same
  conventions as `run-village-anyror.mjs`: `--name` resolved via `data/catalog/village-codes.json`,
  state in `output/_village-state/{oldnew,mutations}-<Name>.json`, `--status`, `--dry`, `--max`,
  exit 3 on WAF, 4–7 s jitter, headed `.chrome-profile-anyror-auto`, `--mock=<dir>` (form.html,
  result-<key>.html, result-<key>.p<N>.html), a new exit 5 for "layout unknown: page saved".
- Guard before any browser start: refuse if any `output/_village-state/*.loop.lock` is held
  (`flock -n`), if any village-loop / run-village-* / run-anyror-auto / fetch-deeds /
  village-watchdog process is alive, or if a Chrome has `--user-data-dir=...anyror-auto`
  (or its `SingletonLock` pid is alive). The watchdog counts because it starts AnyRoR loops.
- Mutations: one file per month `output/<Name>_mutations/<YYYY-MM>.json`; the previous version
  moves to `_history/`; `--diff` prints new / changed / removed entries per month.
- Old-to-new rows are site-asserted: per identity §2 they may enter `survey_link` only as
  `state='candidate'`, never as confirmed links.
- Tests: `packages/anyror/test/*.test.mjs` and `packages/captcha/test/*.test.mjs` (`node --test`,
  the repo's convention from `packages/maps/test`).

## Next

1. After the village loop and watchdog are stopped: one `--dry` run per runner captures items
   1 and 3 above (form only, no submit); one `--max=1` captures 2 and 4.
2. Finish the parsers against those pages, then add them as fixtures.
