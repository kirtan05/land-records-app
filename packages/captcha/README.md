# CAPTCHA automation

Two portals, two CAPTCHAs, two different solvers. Both are solved automatically; the
human fallback is the exception, not the path.

| | iRCMS | AnyRoR |
|---|---|---|
| Delivery | SVG, answer in `<text>` nodes | 190×80 PNG, baked into the page as a data URI |
| Charset | 6 chars, `[0-9a-f]` (an md5 fragment) | 6 digits |
| Method | Deterministic parse — sort by `x`, join | 6-head × 10-class CNN |
| Accuracy | Exact. No OCR involved. | **98.69%** on the held-out test split |
| Training data | None needed — the SVG *is* the label | 2,701 real captchas, hand-tagged |

---

## Layout

```
packages/captcha/
├── pipeline/     fetch → tag → train → eval → export      (the AnyRoR CNN)
├── solvers/      ircms.mjs — the deterministic iRCMS solver
├── model/        trained artefacts (.pt, .onnx, .weights, .split.json)
├── samples/      the hand-tagged corpus  (not in git — see below)
├── runners/      scripts that drive a live site end-to-end
├── pdf/          offline PDF assembly from fetched records
├── probes/       one-off diagnostics kept for reference
└── runs/         run logs and caches (not in git)
```

---

## The AnyRoR pipeline

Trained **only on real captchas harvested from the live site and tagged by hand.** Each
stage writes the input for the next.

### 1 · Fetch

```bash
node packages/captcha/pipeline/fetch-anyror.mjs [--n=100] [--delay=5000]
```

Gentle headed harvest — roughly 5 s jittered postbacks, so ~100 samples takes ~9 minutes.
Writes PNGs into `samples/anyror/`. There is no rush here: a fast harvest trips the WAF and
costs you the session.

### 2 · Tag

```bash
packages/captcha/.venv/bin/python packages/captcha/pipeline/tag.py [--port 8765]
```

Opens a keyboard tagger in the browser. Type 6 digits per image; it writes
`samples/anyror/labels.csv` incrementally, so it is safe to stop and resume.

### 3 · Train

```bash
packages/captcha/.venv/bin/python packages/captcha/pipeline/train.py \
    --augment --epochs 60 --bs 64
```

Splits the labelled set 80/10/10 and writes `model/anyror_cnn_real.pt`, a matching
`.onnx`, and `model/anyror_cnn_real.split.json`.

**The split is recorded by filename, not by seed.** `labels.csv` keeps growing as you tag,
so a seed alone would silently shuffle yesterday's test images into today's training set
and quietly inflate every number after it.

Model selection happens on val. The test split is scored exactly once, at the end.

### 4 · Eval

```bash
# the honest number — data the model has never seen
packages/captcha/.venv/bin/python packages/captcha/pipeline/infer.py \
    --dir samples/anyror --eval --split test
```

Current model, 2,701 hand-tagged samples:

| Split | Exact | Wrong at confidence > 0.9 |
|---|---|---|
| **test** (229, held out) | **98.69%** | 1 |
| val (229) | 98.69% | 0 |
| all labelled (2,701) | 99.11% | 2 |

Throughput is ~1,000 img/s on CPU, decode included — the solve is never the bottleneck in
a scrape.

Quote the **test** number. The all-labelled figure includes the training set and is not a
measure of generalization.

### 5 · Export for the app

```bash
packages/captcha/.venv/bin/python packages/captcha/pipeline/export_weights.py
```

Folds each conv+BN pair into a single conv and writes a flat float32 blob,
`anyror_cnn_real.weights`. The Android app runs a **pure-Kotlin forward pass** over it —
no ONNX Runtime, no native libraries on the device. Copy the blob to
`apps/android/app/src/main/assets/`, which is the one tracked copy of the model.

### Inference

```bash
packages/captcha/.venv/bin/python packages/captcha/pipeline/infer.py <png>...
packages/captcha/pipeline/infer.py --dir samples/anyror --csv out.csv
```

Prints the code, and the joint confidence to stderr. The runners call this directly.

---

## What was tried and abandoned

**Synthetic lookalikes did not work.** A generator replicating the captcha style (pattern
type, colour, per-char rotation and jitter) produced 60k labelled-by-construction images.
A model trained on them scored **~14% on real captchas** — the synthetic distribution was
simply too far from the real one. It was dropped in favour of tagging real samples by
hand, which is where 98.69% came from. The generator, its 60k images and the
synth-trained checkpoint have all been deleted.

Do not reintroduce synthetic data without first measuring it against `samples/anyror`.

Off-the-shelf OCR also fails on this captcha, measured on the same real set:

| Approach | Exact |
|---|---|
| tesseract (6 preprocessing variants) | ≤ 16% |
| ddddocr (generic captcha CRNN) | 44% |
| **this CNN, trained on real tagged data** | **98.69%** |

DeepSeek-OCR was considered and deferred: a 3B document-VLM is the wrong shape for a fixed
6-digit captcha — GPU-only, seconds per image, and captcha patterns are out of its
distribution.

---

## The sample corpus

`samples/` holds 3,075 AnyRoR PNGs (2,701 tagged) and 201 self-labelled iRCMS samples.

**It is not in git**, and it is not regenerable — the tagging is hours of manual work. It
is kept compressed as `samples.zip` (9.6 MB) beside this README, with a second copy in
`../irmsc-personal-archive/datasets/captcha-dataset.zip`.

```bash
cd packages/captcha && unzip samples.zip     # restore before training or eval
```

`model/*.pt` and `model/*.onnx` are ignored too. The one model artefact in git is the
`.weights` blob under the app's `assets/`, because it cannot be rebuilt without this
corpus and the app's solver is dead without it.

---

## Runners

```bash
node packages/captcha/runners/run-village-ircms.mjs              # whole village, resumable
node packages/captcha/runners/run-anyror-auto.mjs --n=5          # CNN-solved integrated fetch
node packages/captcha/runners/run-bhalej-full.mjs --surveys=174/p1,239
node packages/captcha/pdf/combine-survey-pdf.mjs Bhalej_174_P1   # staple one survey's PDFs
```

`run-village-ircms.mjs` is resumable through `output/_state.json`; its log is at
`output/village-run.log`.

Another village: `... run-village-ircms.mjs --district=ANAND --taluka=Umreth --village=Bhalej` (survey list = the site's dropdown, cached in `data/catalog/village-surveys/`).
Per-village state `output/_village-state/ircms-<Village>.json`, log `output/village-ircms-<Village>.log`; a WAF block page aborts with exit code 3.

### A whole village of AnyRoR integrated records

```bash
node packages/captcha/runners/run-village-anyror.mjs --max=3 --dry      # cascade + solve, never submit
node packages/captcha/runners/run-village-anyror.mjs                    # Bhalej, one session of up to 300
node packages/captcha/runners/run-village-anyror.mjs --district=15 --taluka=03 --village=029 --name=Bharoda
node packages/captcha/runners/run-village-anyror.mjs --name=Bhalej --status   # summary only, no browser
```

Record type 8 only, for every option in the village's survey dropdown. It does not fetch entry
scans, record type 6 or deeds. Per survey it writes the same files as `run-bhalej-full.mjs`
to `output/<Name>_<TOKEN>/`: `anyror_<Name>_<TOKEN>.html`, `.json` (the label fields, the
computerised-entry and deed grids as printed on the page, the entry index, and the current
holders from `#grdKhata` as `owners` / `khatas` / `khata_no`, verbatim Gujarati), and
`AnyRoR_<Name>_<TOKEN>_Integrated.pdf` via `applyCleanFormat`. `<TOKEN>` is `surveyToken()`.

- **Survey list.** The dropdown is read once and cached at `data/catalog/village-surveys/<Name>.json`,
  with each option's value and text kept verbatim. Pass `--refresh-catalog` to read it again. Bhalej
  has 2,341 options; the app's `assets/surveys/15_03_027.json` has 2,342, and the extra one has
  since left the dropdown.
- **Resume.** `output/_village-state/<Name>.json` records `pending | done | failed | skipped` per
  token, plus a `summary.remaining`. Surveys that already have all three files in `output/` count
  as done. A survey whose INTEGRATED record and page bytes are both in `land.db`/`blobs/` is
  skipped. A captcha or network failure is retried in a later session, up to 3 sessions. If the
  site answers that the record does not exist, or the survey has left the dropdown, it is not
  retried.
- **Pacing:** headed `.chrome-profile-anyror-auto`, one tab, one session. The cascade (four
  full-page postbacks) runs once per session. After each survey the runner goes Back to the form and
  reloads it. The form page is `no-store`, so Back shows ERR_CACHE_MISS, and the reload re-POSTs the
  postback that rendered the form. That one request brings back the form with the places still
  selected and a new captcha. A full cascade is redone only when that fails. Waits are for the real
  condition plus a 300–600 ms floor, with 4–7 s between surveys. At most 3 captcha solves per survey,
  and **exit 3 on the first WAF block page**. Exit 4 means 5 errors in a row (site or network down).
- **Log.** `output/village-anyror-<Name>.log` gets one tab-separated line per survey: time, raw
  survey, token, status, elapsed, note. The note ends in `form=reuse|reload|refresh|cascade`, which
  says how the form was reached for that survey.
- **land.db.** Nothing here writes to `land.db`. `packages/sync/land.mjs` fetches straight into
  the DB and has no command that imports `output/`. Ingesting a whole village would also make
  `land.mjs fetch`/`watch` queue VF-7/12 and iRCMS for every survey, and `push` would sync all
  of them to the phone. That needs a decision before anyone builds it.

The loop runs sessions until the village is finished:

```bash
setsid nohup packages/captcha/runners/village-loop.sh >/dev/null 2>&1 &        # Bhalej
setsid nohup packages/captcha/runners/village-loop.sh --name=Bharoda --village=029 >/dev/null 2>&1 &
```

It runs a session of 300, sleeps a random 15–25 minutes, and repeats. It stops when
`summary.remaining` reaches 0. On exit 3 (WAF) it stops and does not retry; restart it by hand
after a long wait. It also stops after 3 failing sessions in a row that make no progress. Its log,
including each session's console output, goes to `output/village-loop-<Name>.log`. A `flock` keeps
it to one loop per village. A new loop first waits for any runner already running for the same
village, so a loop can be replaced mid-session (see `docs/RUNBOOK-village-runs.md`).

---

## Gotchas

- **Both sites WAF-block headless Chrome.** Every runner drives a headed persistent profile
  (`DISPLAY=:1`) and aborts on the first FortiWeb block page rather than retrying into a ban.
- **Never re-fetch the AnyRoR captcha image.** It is already in the DOM as a data URI —
  read `img#ContentPlaceHolder1_i_captcha_1`. Re-fetching rotates the code server-side and
  invalidates the one on screen.
- **One captcha, one round.** AnyRoR regenerates on every postback; iRCMS on every
  `return_captcha` call and on every failure. On "invalid captcha", refresh *then* re-solve —
  never solve twice against the same page state.
- **Never reload the form while waiting on a solve.** ViewState preserves the cascade
  across a wrong-captcha postback; a reload throws the whole selection away.
