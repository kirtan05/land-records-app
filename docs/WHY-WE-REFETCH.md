# Why the corpus is re-fetched, not migrated

Decided 2026-08-23. The old scrape dump now lives in `oldoutput/` (gitignored) and
**nothing reads it**. The corpus is rebuilt from dad's survey list. This records why, so the
question is not reopened.

## 1. It was mostly not land records

Measured over the 183 surveys in the old dump:

| Record type | surveys holding it |
|---|---|
| iRCMS cases | 174 (95%) |
| Integrated land record | **20 (10%)** |
| VF-7/12 | **10 (5%)** |
| Red entries | 11 (6%) |
| Deeds | 3 (1%) |

162 of 183 surveys had iRCMS case data and **no land record at all** — no Integrated, no
VF-7/12. The dump was an iRCMS case sweep of Bharoda, not a corpus. Migrating it would have
carried across mostly the thing dad does not open the app to read.

## 2. Its directory names were lossy, and the converter inherited that

The flat directory names came from a tokenizer that **strips Gujarati letters** — the bug
CLAUDE.md records as having fused 250 surveys. 21 of 187 directories were misnamed:

| true survey | flat dir | correct token |
|---|---|---|
| `100/1/બ` | `100_1_` | `100_1_B` |
| `247/3/અ` | `247_3_` | `247_3_A` |
| `499/2બ` | `499_2` | `499_2B` |
| `562/1ક` | `562_1` | `562_1K` |

`tools/identity/convert-output.mjs` derives identity from the **directory name**
(`I.surveyToken(splitDirName(name).survey)`), so it tokenized an already-mangled string and
wrote **15 of 183 survey uids wrong**. The phone, reading AnyRoR's real survey string,
writes `499_2B`; the converter wrote `499_2`. Two uids for one parcel — the merge that the
whole unified-DB design rests on can never unite them. And `499_2` would fuse with a genuine
`499/2` if one were ever added.

`npm run check:convert` did not catch it, because `--check` asserts **idempotence** — two
runs producing a byte-identical database — not correctness. A consistently wrong converter
passes.

Same function, second defect: every village was placed with
`provisionalPlaceId('Anand', '', village)`, filing Salun Talpad (which is **Kheda / Nadiad**)
under Anand with an empty taluka.

## 3. Everything in it is re-fetchable, and a fresh fetch is better

Dad's old data is assumed possibly-incomplete and possibly-wrong — he may have missed some
or captured the wrong thing. The acceptance test is therefore **completeness per survey**
(every record type the site actually serves is present), never a checksum against what he
had. Fixing a corpus we are about to re-fetch is work with no product.

## What was kept from it

Only the survey numbers, and only as a starting point. The authoritative list is dad's —
taken from his phone's handover export (`Settings → Send marks & links`), not from the
laptop's sweep.
