# Corpus state, 2026-08-23

What the laptop actually holds, measured — not assumed — on the day the sync Worker went
live. Written because the cutover plan rests on "the laptop fetches the full corpus and
uploads it before dad uninstalls" (spec §7), and that sentence hides how much fetching is
still outstanding.

## The restructure

`output/` was **187 flat survey-token directories**. It is now `corpus/`, laid out as
`District/Taluka/Village/<token>/`, built by `packages/sync/restructure-output.mjs`.
Files are hardlinked, so it costs no extra disk and `output/` survives untouched as the
safety net. A tar snapshot also exists at
`~/Desktop/projects/irmsc-output-backup-2026-08-23.tar` (494 MB, 1437 entries).

```
176  Anand/Umreth/Bharoda
  6  Anand/Umreth/Bhalej
  1  Kheda/Nadiad/Salun Talpad
  1  _unplaced/1257          survey 1257, VF-7/12 scans, no place evidence anywhere
  3  empty, skipped          1257P, Salun_125, Valetva_41
  6  corpus-level files      -> _meta/ (scraper state, master xlsx, run log)
```

1223 files in, 1223 files out.

### Two hazards it had to avoid

**The flat directory names are lossy.** They were produced by an older tokenizer that
strips Gujarati letters — the bug CLAUDE.md records as having fused 250 surveys. Measured
on this corpus, 21 of 187 directories are misnamed:

| `_summary.json` surveyKey | flat dir | correct token |
|---|---|---|
| `247/3/અ` | `247_3_` | `247_3_A` |
| `499/2બ` | `499_2` | `499_2B` |
| `562/1ક` | `562_1` | `562_1K` |
| `317/અ2/p` | `317_2_P` | `317_A2_P` |
| `247/1+3બ/p1` | `247_13_P1` | `247_1+3B_P1` |

`499_2` and `562_1` would collide with a real `499/2` and `562/1`. Nothing has fused *yet*
— only because this corpus does not happen to contain both — so the restructure recovers
the true survey number from the scrape payload and re-tokenizes with the current
`surveyToken()`. The directory name is never trusted. Collisions are checked; the run
refuses on any. **Current count: 0.**

**Place must be resolved, never guessed.** The first implementation used a plain substring
search over the 16,044-name village catalog and misfiled five directories: the three-letter
names `Nar`, `Rel` and `Zar` matched inside ordinary words, sending six Bhalej parcels to
Amreli. Resolution now requires, in order: `_summary.json` `dtv` (verbatim
`DISTRICT / Taluka / Village`), then an exact catalog hit on the directory-name prefix, then
a whole-word text match of a village name at least five characters long and unique in the
catalog. Anything unresolved is quarantined, not assigned.

## What the corpus actually contains

This is the part that matters for the cutover.

| Record type | Surveys holding it | of 183 |
|---|---|---|
| iRCMS cases | 174 | 95% |
| Integrated (AnyRoR land record) | 20 | **10%** |
| VF-7/12 | 10 | **5%** |
| Red entries | 11 | 6% |
| Deeds | 3 | 1% |

```
162  IRCMS only          ← no AnyRoR land record at all
  6  INTEGRATED+IRCMS+VF712
  5  ENTRIES+INTEGRATED+IRCMS
  3  INTEGRATED+VF712
  3  ENTRIES+INTEGRATED
  3  DEEDS+ENTRIES+INTEGRATED
  1  IRCMS+VF712
```

**The laptop corpus is an iRCMS case sweep of Bharoda, not a land-record corpus.** For 162
of 183 surveys the actual land record — the thing dad opens the app to read — has never
been fetched here.

## The laptop and the phone are complementary, not overlapping

Measured against the tablet handover export (`~/Desktop/handover-2026-08-23.ndjson`):

- tablet: **15 surveys**, and they are nearly complete — 14 Integrated, 14 VF-7/12,
  13 iRCMS, 4 Deeds.
- **6 of those 15 surveys do not exist in the laptop corpus at all**:
  `41`, `845_A`, `851`, `901_P`, `902`, `906`.

So "the laptop already has everything, dad can wipe" is false in both directions: the laptop
has breadth (183 surveys of iRCMS) and the device has depth (complete record sets), and each
holds surveys the other has never seen.

## Consequence for the cutover

Spec §7 step 1 is "fetch the full corpus on the laptop". Measured, that step is:

- **163 Integrated records** to fetch (183 − 20)
- **173 VF-7/12 sets** to fetch (183 − 10)
- plus every survey on dad's phone that is not in either list — unknown until his handover
  export is in hand, but the tablet's ratio (6 of 15 unseen) suggests it will not be small.

All of it under the AnyRoR politeness pacing and WAF rules in `packages/anyror/`, with the
CNN captcha solver in the loop. This is the long pole of the cutover, and it is not
optional: uninstalling before it completes destroys what the phone holds, because
`BlobStore` bytes live in app-private `filesDir/` and the handover bundle carries
`blob_sha` references only, never bytes.

**The device must not be wiped until this fetch is done and audited.** The audit is per
survey and per record type — the completeness table above, regenerated — not a checksum
comparison against the old device.

---

## The converter writes 15 wrong survey uids

`tools/identity/convert-output.mjs` derives each survey's identity from the **directory
name**:

```js
const { village, survey } = splitDirName(name);   // name = "100_1_"
const token = I.surveyToken(survey);              // -> "100_1"
```

Because the flat directory names are the lossy pre-2026-08-14 tokens (above), the converter
tokenizes an already-mangled string. Measured, **15 of 183 surveys get the wrong uid**:

| flat dir | converter writes | correct | true survey |
|---|---|---|---|
| `100_1_` | `100_1` | `100_1_B` | `100/1/બ` |
| `247_3_` | `247_3` | `247_3_A` | `247/3/અ` |
| `499_2` | `499_2` | `499_2B` | `499/2બ` |
| `562_1` | `562_1` | `562_1K` | `562/1ક` |
| `317_2_P` | `317_2_P` | `317_A2_P` | `317/અ2/p` |
| `247_13_P1` | `247_13_P1` | `247_1+3B_P1` | `247/1+3બ/p1` |

This is not cosmetic. The phone tokenizes from AnyRoR's real survey string, so it produces
`499_2B`; the desktop produces `499_2`. **Two uids for one parcel — the merge can never
unite them**, which is the entire premise of
`docs/specs/2026-08-14-unified-db-and-autofetch-design.md`. And `499_2` would fuse with a
genuine survey `499/2` if the corpus ever acquired one, which is the 250-survey fusion bug
CLAUDE.md records, arriving by a different door.

`npm run check:convert` does not catch it: `--check` asserts **idempotence** (two runs
produce a byte-identical database), not correctness. A consistently-wrong converter passes.

Second defect, same function: every village is placed with

```js
I.provisionalPlaceId('Anand', '', village)
```

so Salun Talpad — which is **Kheda / Nadiad** — is recorded under Anand with an empty taluka.

### Why the restructure fixes this for free

In `corpus/`, the leaf path already *is* the answer:

```
corpus/<District>/<Taluka>/<Village>/<correct token>/
```

The token was re-derived from the true survey number and the place was resolved from
content. So the ingest should read `corpus/`, not `output/`, and take identity from the
path plus `_restructure.json` (which records the true `survey` string for every directory)
rather than re-tokenizing a directory name. That removes both defects rather than patching
one.
