# Scraper Architecture & Optimization Notes (AnyRoR + iRCMS)

Unified `main` architecture in `/home/kirtan/Desktop/projects/irmsc` (`kirtan05/land-records-app`) for scraping all **899 villages** of **Anand (15)** and **Kheda (16)** across Gujarat's two land-record portals:

- **AnyRoR** (`https://anyror.gujarat.gov.in/LandRecordRural.aspx/1000`): 7/12, 8A, old/new survey notes, integrated property-transfer deeds -> JSON + Gujarati A4 PDF (`output/<Village>_<TOK>/`).
- **iRCMS** (`https://ircms.gujarat.gov.in/ViewSurveyList`): revenue/non-revenue cases + PDF orders (`oldoutput/corpus/<District>/<Taluka>/<Village>/<Token>/`).

This document explains **what is running, why each design choice exists, measured impact, and strict operational guardrails** so future agents do not regress WAF safety or data integrity.

---

## 1. Component Map

| Portal | Orchestrator | Session Runner | Captcha Solver | Browser / Display | Output & Offload |
|---|---|---|---|---|---|
| **AnyRoR** | `packages/captcha/runners/district-run.mjs` | `village-loop.sh --once` -> `run-village-anyror.mjs` | Daemon `pipeline/infer.py --unix-sock` at `output/_district/solver.sock` | Shared `Xvfb :90` + shared Chrome CDP `127.0.0.1:9221+` (`--workers-per-chrome=4`, 1 isolated `BrowserContext` per worker) | `output/<Name>_<TOK>/`, auto-archived via `drive-offload.sh` to `gdrive5tb:landdesk-scrape/anyror/` (JSON kept locally) |
| **iRCMS** | `packages/captcha/runners/district-ircms.mjs` | `run-village-ircms.mjs` + `core/scrape.mjs` | In-browser SVG/OCR in `solvers/ircms.mjs` | Shared `Xvfb :95` + **1 Chrome per worker** via CDP `127.0.0.1:9231+` (`--workers-per-chrome=1`) | `oldoutput/corpus/<District>/<Taluka>/<Village>/<Token>/`, auto-archived via `drive-offload-ircms.sh` to `gdrive5tb:landdesk-scrape/ircms/` (JSON/CSV kept locally, PDFs deleted after verify) |

---

## 2. Why Headed Chrome Is Non-Negotiable (and Why Pinchtab / Rust / Raw HTTP Fail)

- **FortiWeb TLS + automation fingerprinting**: `anyror.gujarat.gov.in` and `ircms.gujarat.gov.in` sit behind FortiWeb WAF. Non-Chrome HTTP clients (`curl`, `wget`, Node `fetch`, Playwright `ctx.request` with default headers) and **headless Chrome** receive block/challenge pages or connection resets, risking IP-level cooldowns. **Never send non-Chrome HTTP traffic to AnyRoR.**
- **Why Pinchtab / Rust headless browsers do not help here**:
  1. Pinchtab is an HTTP control shim wrapping Chrome; it cannot improve Chrome TLS acceptance or bypass server ASP.NET TTFB.
  2. Lightweight Rust DOM engines lack FortiWeb's Chrome TLS/JS fingerprint and Blink's Gujarati HarfBuzz/font shaping needed to render lossless A4 Gujarati PDFs (`anyror_<Name>_<TOK>.pdf`).
  3. Because the bottleneck in the optimized path is **server latency (ASP.NET postback TTFB)** rather than local DOM scripting, keeping real headed Chrome on `Xvfb` with shared CDP pools gives both full WAF fidelity and minimal laptop overhead.

---

## 3. AnyRoR Pipeline: Every Optimization & Why It Exists

### 3.1 Eliminate Bogus `/LandRecordRural.aspx/(js|css|img|assets)/` Requests
- **Problem**: AnyRoR serves the form from `/LandRecordRural.aspx/1000`. Relative URLs like `js/...`, `css/...`, `img/...` resolve against `/LandRecordRural.aspx/`, triggering **12–14 full ASP.NET 266 KB HTML rebuilds** per form load — inflating WAF hit count (`~16` hits/survey) and form load latency.
- **Fix**: Intercept and abort `/LandRecordRural\.aspx\/(js|css|img|assets)\//i` in `run-village-anyror.mjs`.
- **Effect**: Cuts ASP.NET requests per survey from **~16 to 2–3 (~80% less server/WAF load)** while keeping every required form script intact.

### 3.2 In-Browser `fetch()` Fast Path + Overlapped `LocalPdfQueue`
- **Problem**: Navigating to the result page inside the live AnyRoR tab forced full re-navigation + full cascade/reload (~5.6 s client/asset overhead per survey) and risked losing the selected district/taluka/village cascade state.
- **Fix (`--mode=fetch`, default; `--mode=nav` fallback)**:
  - Keep the main tab parked on `/LandRecordRural.aspx/1000` with its `ASP.NET_SessionId` and cascade state intact.
  - Refresh captcha (`POST /CaptchaService.asmx/GetCaptcha`), solve via Unix socket, and submit `POST /LandRecordRural.aspx/1000` via in-browser `fetch()` (preserving exact Chrome TLS/cookies and live `__VIEWSTATE`/`__EVENTVALIDATION` tokens extracted cleanly after each response).
  - Queue returned result HTML to `LocalPdfQueue`: a second `BrowserContext` renders the local Gujarati A4 PDF in the background against cached `assets/anyror-css/` served from memory at `http://anyror.local`, removing `~0.1–0.3 s` rendering + `writeFile` off the survey hot loop.
- **Parity**: Verified 10/10 on live Kasor surveys — identical 24-key JSON and 4-page Gujarati A4 PDF.

### 3.3 Shared Single-Thread Unix-Socket Captcha Solver
- **Problem**: Previously each worker spawned its own `infer.py` process with default PyTorch/OpenCV threading (**4 processes × 34 threads = 136 threads, ~328 MB RSS**).
- **Fix**: `packages/captcha/pipeline/infer.py --unix-sock <path>` runs once per orchestrator (`output/_district/solver.sock`), forces `cv2.setNumThreads(1)` and single-thread PyTorch (`--threads 1` default in sock/serve mode), and serves binary length-prefixed requests to `run-village-anyror.mjs` (`--solver-sock` / `ANYROR_SOLVER_SOCK`).
- **Measured footprint**: **1 process, 5 threads, ~0.2% CPU, ~85 MB RSS**, solving in `cap=0.1–0.3 s`.

### 3.4 Shared `Xvfb :90` + Shared Chrome CDP Pool
- **Problem**: Running 1 `Xvfb` + 1 full Chrome per worker consumed ~48 processes / 724 threads / 5.9 GB RSS / 1.67 GB PSS across 4 workers.
- **Fix**: `district-run.mjs` launches one `nice -n 15 Xvfb :90` and one headed Chrome per `--workers-per-chrome=4` workers (`127.0.0.1:9221`, `9222`, ...). Each worker connects via Playwright `connectOverCDP` and opens isolated `BrowserContext`s, keeping `ASP.NET_SessionId` completely isolated per lane (verified 12/12 across 4 simultaneous lanes with zero cookie cross-talk).
- Fallback: `--isolated-chrome` restores per-worker Xvfb/Chrome; `--proxy=<url>` (or `ANYROR_PROXY`) sets one proxy, while `--proxies=direct,socks5://127.0.0.1:1088` (or `ANYROR_PROXIES`) assigns one egress per Chrome group (`g1` direct home IP, `g2` via Oracle SOCKS5) with independent per-group 3 h WAF cooldowns so one IP cooling down does not stop the other.

### 3.5 Zero-Idle Rotation & Started-First Priority
- **Problem**: Previously a single long-lived `village-loop.sh` held a worker slot idle during its **15–25 minute inter-session pause** (11.5% idle slot waste, plus blocking other villages).
- **Fix**:
  - `district-run.mjs` invokes `village-loop.sh --once` (1 session of `--max=300` surveys, then exits `0`).
  - When a session finishes with `remaining > 0`, `district-run.mjs` sets per-village `retry_after` to 15–25 min in the future while **immediately freeing the worker slot** for another village.
  - `pickNextVillage()` prioritizes **already-started villages** (sorted by highest completion %) before touching new villages, so villages finish cleanly and offload promptly without accumulating half-done disk folders.

### 3.6 Event-Driven Form/Capture + Configurable Jitter
- Replaced fixed `sleep` polls in `run-village-anyror.mjs` with `submitOutcome()` (`Promise.race` over result DOM / error banner / WAF text), single-evaluate `capture()`, and `--jitter=MIN-MAX` (default `2000-4000` ms).

### 3.7 WAF Connection-Drop Detection & Outage/Reconnect Handling
- **Problem**: When FortiWeb drops a TCP connection rather than serving an HTML block page, in-browser `fetch()` throws `TypeError: Failed to fetch` / `ERR_CONNECTION_RESET`. Treating drops as ordinary errors caused exit `4` -> 30-min retries + attempt burn + burst launches across workers, whereas naive drop detection would mistake laptop Wi-Fi/Ethernet drops or power cuts (router outage) for WAF blocks.
- **Fix (`packages/captcha/runners/net-check.mjs` + runners + orchestrators)**:
  - `classifyNetError()` separates local/link/timeout errors (`ERR_INTERNET_DISCONNECTED`, `ERR_NAME_NOT_RESOLVED`, `ERR_NETWORK_CHANGED`, `ERR_ADDRESS_UNREACHABLE`, `ERR_CONNECTION_TIMED_OUT`, timeouts -> `'offline'`) from connection drops (`'drop'`), and `isHardDrop()` requires a real Chromium TCP reset/TLS abort (`ERR_CONNECTION_RESET`, `ERR_EMPTY_RESPONSE`, `ERR_CONNECTION_CLOSED`, `ERR_CONNECTION_ABORTED`, `ERR_SSL_PROTOCOL_ERROR`) on a `page.goto()` probe **plus** a positive `hasInternet()` TCP check (`1.1.1.1:443` / `8.8.8.8:53`, never target portals) before ever counting toward WAF `exit 3`.
  - When `hasInternet()` is `false` (Wi-Fi/Ethernet drop, router power cut, upstream ISP outage), both runners exit **`4`** without marking surveys failed or incrementing survey `sessions`.
  - Both `district-run.mjs` and `district-ircms.mjs` probe `hasInternet()` every `tick()` (20–30 s): while offline they set `network_offline`, pause launches and Drive offload without burning village `attempts` or triggering WAF cooldowns, and **automatically clear `site_pause_until` + transient `retry_after` timers for immediate resume** as soon as connectivity returns. HTTP `403`/`429` or two verified hard drops while online still abort immediately with `exit 3`.
  - **Single-POST `HTTP 500` false-positive recovery (huge `__VIEWSTATE` villages)**: On ~4,000-survey villages (`Alina`, `Tarapur-1501042`), FortiWeb occasionally returns `HTTP 500` ("The URL you requested has been blocked") on one POST body even when the IP is not banned. `run-village-anyror.mjs` runs a `GET ANYROR_URL` navigation probe: if `GET` is clean, it pauses 5–8 s and regenerates a fresh `__VIEWSTATE` via cascade; if a second single-POST block hits in the same session, it exits **`6`** so `district-run.mjs` rests **only that village** (60 m, or 6 h on the 3rd consecutive hit) without penalizing or cooling down the IP group. If `GET` is also blocked, it still aborts immediately with `exit 3`.

### 3.8 Single-Process Python Batch Offload (`drive-offload.sh`)
- **Problem**: Offloading finished villages previously shelled out per-file `stat` and `sha256sum` across thousands of files (~21,000 bash forks per village).
- **Fix**: Replaced the 3 bash loops with 3 single-process `python3 -I` passes (`os.stat` + `hashlib.sha256`), preserving exact manifest TSV format and abort-before-delete verification (`exit 4`).
- **Measured result**: Full offload of `Rinza-1501001` (tar `.zst` + rclone copy to `gdrive5tb:landdesk-scrape/anyror/` + integrity check + delete archived `.pdf`/`.html` while keeping `anyror_*.json` locally) completed in **44 seconds**.

### 3.9 Measured Before vs After (AnyRoR)

| Metric | Before (`402eb37`, 4 workers) | After (`main`, 8 workers live) |
|---|---|---|
| Per-survey working / wall time | ~27 s working / ~31.3 s wall (47–51 s at 01:00 IST spike) | **1.3 s** median working / **4.3 s** wall morning (~22 s / 25 s night) |
| Idle worker slot waste | 11.5% (20 min pause inside loop) | **0%** (`--once` slot rotation; village still rests 15–25 m) |
| ASP.NET requests / survey | ~16 (12–14 bogus asset rebuilds) | **2–3** (**-80%** WAF/server hits) |
| Captcha solver processes | 4× `infer.py` (136 threads, 328 MB RSS) | **1× `infer.py` sock daemon (5 threads, 0.2% CPU, 85 MB RSS)** |
| Display & Browser footprint | 4× `Xvfb`, 4× isolated Chrome (48 procs, 724 threads, 158% CPU, 5.9 GB RSS / 1.67 GB PSS) | **1× `Xvfb :90`, 2× shared Chrome CDP (`--workers-per-chrome=4`)** |
| First-try captcha accept | ~89–95% | **100%** (across 74 audited live + test surveys) |
| Live throughput | ~7 surveys/min (~410/hr) | **2,117–2,254 surveys/hr** observed (0 WAF blocks) |

---

## 4. iRCMS Pipeline (`district-ircms.mjs` + `run-village-ircms.mjs`)

### 4.1 Optimizations Made
- **Direct JSON case parsing (`packages/captcha/solvers/ircms.mjs`)**: Returns structured `cases` directly from `ViewSurveyListController` JSON rather than waiting for DataTables DOM rebuild and scraping table rows; detects HTTP `403`/`429`, WAF HTML, non-JSON WAF responses (`bad response` -> exit 3), and `conn_drop` for probe-based WAF detection.
- **Condition-based case wait (`packages/core/scrape.mjs`)**: Replaced a blind `2500 ms` `waitForTimeout` per opened case tab with `waitForFunction` checking for table cells, `window.close()`, or alert dialog completion + `200 ms` settle, cutting multi-case overhead by ~2 s/case.
- **Unique `--state-name` disambiguation**: **43 duplicate English village names** exist across Anand + Kheda (for example two `Kasor`s in Anand and Sojitra). `district-ircms.mjs` passes `--state-name=<uniqueQueueName>` so logs (`output/village-ircms-<Name>.log`), state (`output/_village-state/ircms-<Name>.json`), and catalogs (`data/catalog/village-surveys/ircms-<Name>.json`) never collide, while `corpusDir` separates files by `oldoutput/corpus/<District>/<Taluka>/<Village>/`.
- **Measured smoke test**: Kasor (`--max=5`, 1 case + order PDF + 4 no-case) completed in **7 s** (~43 surveys/min/worker vs ~7/min previously).

### 4.2 Why iRCMS Must Use `--workers-per-chrome=1` (CDP `DialogManager` Bug)
- When a survey has a non-revenue entry, `https://ircms.gujarat.gov.in/viewnewcasestatus` fires a native `window.alert(...)` on load and closes itself.
- If multiple Playwright `connectOverCDP` clients attach to the same Chrome instance (`--workers-per-chrome=4`), Chrome broadcasts `Page.javascriptDialogOpening` over CDP to **all** connected clients, even for tabs inside another client's `BrowserContext`.
- Whichever client loses the dismiss race throws an unhandled `ProtocolError: Page.handleJavaScriptDialog: No dialog is showing` (`exit 1`).
- **Fix (in both scripts)**:
  1. `district-ircms.mjs` defaults to **`--workers-per-chrome=1`** (1 lightweight `--renderer-process-limit=2` Chrome per worker, all sharing `Xvfb :95`).
  2. `run-village-ircms.mjs` ignores stray `Page.handleJavaScriptDialog` unhandled rejections and exits **`2`** (not `1`) when a dropdown name truly does not exist, so `district-ircms.mjs` only permanently marks a village failed on `exit 2` and retries transient crashes (`exit 1`) normally.

---

## 5. Strict Operational Guardrails for Future Agents

1. **NEVER touch live orchestrators or edit `village-loop.sh` in place**:
   - AnyRoR (`district-run.mjs`, `:90`) and iRCMS (`district-ircms.mjs`, `:95`) run unattended for weeks.
   - Bash reads shell scripts incrementally: never edit `packages/captcha/runners/village-loop.sh` in place while loops are active (write a temp file and `mv`, or stop orchestrators first).
   - Never run `packages/captcha/runners/village-watchdog.sh` — it is superseded by `district-run.mjs` and `district-ircms.mjs` (both refuse to start if watchdog is alive).
2. **How to test safely beside live runs**:
   - Use a separate display (e.g. `DISPLAY=:97` backed by a throwaway `Xvfb :97`), a separate `--profile=.chrome-profile-test-...`, a fake `--name=Test...` with `--catalog=<ExistingVillage> --max=3`, and never touch `:90`, `:95`, `output/_district/`, or `output/_district_ircms/`.
3. **Never commit scrape artifacts or PII**:
   - `output/`, `oldoutput/`, `*.pdf`, and `packages/captcha/deeds-run.json` (contains owner names) are gitignored — verify `git status -s` before committing.
4. **Known AnyRoR parsing quirk (`lblSurveyNo`)**:
   - AnyRoR renders Gujarati letter **`પ`** (`U+0AAA`, pa) instead of digit **`૫`** (`U+0AEB`, 5) in `lblSurveyNo` (e.g. `૨૮પ` for `285`). Downstream parsers must handle or preserve `raw` survey numbers accordingly.
5. **Known Future Optimization (~600–800 MB PSS savings)**:
   - Each AnyRoR worker currently creates two `BrowserContext`s (`lane` for `fetch()` + `pdfCtx` for `LocalPdfQueue`). Reusing one shared `pdfPage` per Chrome group (or rendering in a second tab inside `lane.ctx`) eliminates duplicate Blink renderer processes per worker.
6. **Oracle Cloud `hikrec` (`140.245.248.22`, Hyderabad)**:
   - That VM only has ~952 MB RAM (~700 MB available) and runs a latency-sensitive CCTV NFS mount (`~/Desktop/projects/hikvision/docs/CLOUD-DISK.md`). **Never run Chrome there.** Running a self-reconnecting SSH SOCKS5 relay (`packages/captcha/runners/ssh-socks-relay.sh 1088 ubuntu@140.245.248.22 ~/.ssh/hikrec_oracle`) uses ~3 MB RAM and gives `district-run.mjs --proxies=direct,socks5://127.0.0.1:1088` a second clean egress IP (4 workers on home IP + 4 workers on Oracle). If even more hosts are needed later, upgrade Oracle to PAYG Always Free Ampere A1.Flex (4 ARM cores / 24 GB RAM).
