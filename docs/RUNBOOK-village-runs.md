# Runbook: whole-village runs

> **Current operations (Anand + Kheda, 899 villages):** Use the parallel district orchestrators below (`district-run.mjs` for AnyRoR, `district-ircms.mjs` for iRCMS). See [SCRAPER-ARCHITECTURE.md](./SCRAPER-ARCHITECTURE.md) for how the unified `main` architecture works, measured speed/footprint gains, and WAF safety rules. The single-village `village-loop.sh` / `village-watchdog.sh` workflow further down is kept for manual single-village diagnostics only — **never run `village-watchdog.sh` alongside the district orchestrators**.

## District-wide runs (current — Anand + Kheda)

| Portal | Start (detached) | Status / Dry plan | Graceful stop | Display & Workers |
|---|---|---|---|---|
| **AnyRoR (split 4+4 IPs)** | `setsid nohup packages/captcha/runners/ssh-socks-relay.sh 1088 ubuntu@140.245.248.22 ~/.ssh/hikrec_oracle >/dev/null 2>&1 </dev/null &` then `setsid nohup node packages/captcha/runners/district-run.mjs --workers=8 --workers-per-chrome=4 --proxies=direct,socks5://127.0.0.1:1088 --skip=Alina >/dev/null 2>&1 </dev/null &` | `node packages/captcha/runners/district-run.mjs --status` / `--dry` | `node packages/captcha/runners/district-run.mjs --stop` (`--stop --now` kills in-flight sessions) | `Xvfb :90`, Chrome `g1` (`:9221`, direct home IP) + Chrome `g2` (`:9222`, Oracle SOCKS5 `:1088`), shared `output/_district/solver.sock`, auto Drive offload |
| **iRCMS** | `setsid nohup node packages/captcha/runners/district-ircms.mjs --workers=4 >/dev/null 2>&1 </dev/null &` | `node packages/captcha/runners/district-ircms.mjs --status` / `--dry` | `node packages/captcha/runners/district-ircms.mjs --stop` | `Xvfb :95`, 1 Chrome/worker via CDP (`:9231+`, `--workers-per-chrome=1` to avoid non-revenue alert races), auto Drive offload (`drive-offload-ircms.sh`) |

- **Queue & logs**: `output/_district/{queue.json,orchestrator.log,blocks.log,HALT}` (AnyRoR) and `output/_district_ircms/{queue.json,orchestrator.log,blocks.log,HALT}` (iRCMS).
- **Systemd user services (auto-start on boot + `hq` widget pause/data-saver):** Units live in `systemd/land-{socks,anyror,ircms}.service` and symlink into `~/.config/systemd/user/`:
  ```bash
  systemctl --user status land-socks.service land-anyror.service land-ircms.service
  systemctl --user stop land-anyror.service     # pauses cleanly via SIGUSR2
  systemctl --user start land-anyror.service    # resumes immediately
  ```
- **WAF / network recovery**: Both orchestrators halt automatic launches on `HALT` (`>3` exit-3 WAF blocks in 24 h; clear with `--clear-halt`) and apply a 15-minute `site_pause_until` on exit 4 (site/network outage) without burning village attempts.
- **Manual offload check**: `packages/captcha/runners/drive-offload.sh --dry <Village> <DISTRICT_EN> <Taluka_en>` (AnyRoR) and `packages/captcha/runners/drive-offload-ircms.sh <StateName> <DISTRICT_EN> <Taluka_en> <Village_en> --dry` (iRCMS) verify what would be archived to `gdrive5tb:landdesk-scrape/{anyror,ircms}/` (JSON files stay on local disk; PDFs/HTMLs move into verified `.tar.zst` archives).

---

## Single-village manual runs (legacy / diagnostics)

Two runners fetch every survey in one village for the family's own analysis: AnyRoR
integrated records (`run-village-anyror.mjs`, driven by `village-loop.sh`) and iRCMS orders
(`run-village-ircms.mjs`). Details of
each live in `packages/captcha/README.md`; this section covers manual single-village operation. The examples use
Bhalej.

## Check status

One command for everything (progress per village, last log line of each run, live PIDs, disk use,
last watchdog actions):

```bash
packages/captcha/runners/village-status.sh
```

The individual pieces, if you want them:

```bash
node packages/captcha/runners/run-village-anyror.mjs --name=Bhalej --status   # no browser
tail -f output/village-anyror-Bhalej.log
tail -f output/village-loop-Bhalej.log                                        # loop + session console output
tail -f output/village-ircms-Bhalej.log
pgrep -af 'village-loop|run-village'
```

| | AnyRoR | iRCMS |
|---|---|---|
| Per-survey log | `output/village-anyror-<Name>.log` (tab-separated: time, raw survey, token, status, elapsed, note; the note ends in `form=<how>`, see below) | `output/village-ircms-<Village>.log` |
| Loop log | `output/village-loop-<Name>.log` | none |
| State | `output/_village-state/<Name>.json` (`pending/done/failed/skipped` per token, `summary.remaining`) | `output/_village-state/ircms-<Village>.json` |
| Output | `output/<Name>_<TOKEN>/` | under `output/` |

`output/` is git-ignored. Never commit it.

## What a WAF block looks like

The FortiWeb block page replaces the site. The runner detects it, writes state, and exits
with **code 3**. The AnyRoR loop sees exit 3, stops, and does not retry. The iRCMS runner just
exits. Neither will resume by itself, which is intended: retrying into a block extends it.
(Exit 4 is different: 5 errors in a row, meaning the site or network is down.)

## Restart after a block

Wait several hours (do not retry within the hour), then run the same commands. State files
make both runs resume where they stopped.

```bash
# AnyRoR
setsid nohup packages/captcha/runners/village-loop.sh >/dev/null 2>&1 &
# iRCMS
setsid nohup node packages/captcha/runners/run-village-ircms.mjs --district=ANAND --taluka=Umreth --village=Bhalej >> output/village-ircms-Bhalej.log 2>&1 &
```

A `flock` keeps the AnyRoR loop to one per village; a second start exits at once.

## Replace a running AnyRoR loop (e.g. after editing the loop script)

Kill only the loop's bash process, never its node runner, then start the new loop the usual way:

```bash
pgrep -af 'village-loop\.sh'          # confirm the PID is the loop
kill <loop pid>
setsid nohup packages/captcha/runners/village-loop.sh >/dev/null 2>&1 &
```

If a runner for that village is still mid-session, the new loop logs that it is waiting, waits for
the runner to exit, pauses 15 to 25 minutes, then starts its own sessions. If the in-flight session
ended on the WAF block page, the new loop stops with exit 3. Never edit `village-loop.sh` in place
while a loop is running: bash reads a running script as it goes. Write a new file and `mv` it over.
The runner is started fresh every session, so a runner edit takes effect at the next session.

## Unattended: the watchdog

`packages/captcha/runners/village-watchdog.sh` babysits both portals so a run can go overnight.
Every 5 minutes it checks whether an AnyRoR loop and an iRCMS run are alive (by `pgrep`, so runs
started by hand count) and logs to `output/village-watchdog.log`. Queue on both portals: Bhalej,
then Valetva (Kheda / Nadiad), then Chunel (Kheda / Mahudha). Codes are in
`data/catalog/village-codes.json`.

- A finished village (AnyRoR `remaining` 0, iRCMS "VILLAGE RUNNER DONE") hands over to the next one.
- Exit code 3 (WAF block): wait 3 hours, restart the same village (it resumes from state). A third
  block in one night halts that portal until a human looks. Other failures restart after 30 minutes,
  also at most twice a night.
- An iRCMS village whose dropdown name is not found (runner exit 1) is marked failed and skipped.
- It never kills a run and never starts a second one on the same portal.

```bash
setsid nohup packages/captcha/runners/village-watchdog.sh >/dev/null 2>&1 &   # start (one instance, flock)
packages/captcha/runners/village-watchdog.sh --dry                            # one check, prints what it would do
pkill -f village-watchdog.sh                                                  # stop it; runs keep going
```

Its bookkeeping is in `output/_village-state/watchdog/` (delete a `*.failed` or `*.halt.*` file
to let it try again).

## A village other than Bhalej

AnyRoR takes numeric codes (the cascade's option values) plus a name used for file names:

```bash
node packages/captcha/runners/run-village-anyror.mjs --district=15 --taluka=03 --village=029 --name=Bharoda --max=3 --dry   # check first
# trying a runner change beside a live run: own name (state, log, output dirs), the live catalogue, own Chrome profile
node packages/captcha/runners/run-village-anyror.mjs --name=BhalejTest --catalog=Bhalej --profile=.chrome-profile-anyror-test --max=3 --dry
setsid nohup packages/captcha/runners/village-loop.sh --district=15 --taluka=03 --village=029 --name=Bharoda >/dev/null 2>&1 &
```

Every loop argument is passed straight to the runner, so the loop takes the same flags.
Codes for a village are in the app's `assets/surveys/<district>_<taluka>_<village>.json` file names (Bhalej is `15_03_027`).

iRCMS takes names as the site spells them:

```bash
node packages/captcha/runners/run-village-ircms.mjs --district=ANAND --taluka=Umreth --village=Bhalej
```

Its survey list is the site's dropdown, cached in `data/catalog/village-surveys/`.

Parallel iRCMS runs need their own Chrome profile each: copy `.chrome-profile-ircms` to a new
name before first use and pass `--profile=.chrome-profile-ircms-<village>`.

**Non-revenue entries.** A case row reading `-----(PENDING) Next hearing date : NA` with parties
`[NA]v/s[NA]` is a non-revenue note, not a case. Its detail tab only shows an alert ("... નોન-રેવન્યુ
કેસ તરીકે થયેલ છે. Entered By :: <office>, Entered On :: <date>") and then closes itself. The runner
saves that alert text as the record (`non_revenue`, `site_message` in `caseN.json`) and as the case
PDF. There is no order. Before 2026-10-16 these failed with "Target page, context or browser has
been closed". A survey whose cases all fail is now marked `error` and retried on the next run; it is
not marked `done`.

## How long it takes

- **AnyRoR:** sessions of 300 surveys, then a random 15 to 25 minute pause, with 4 to 7 s between
  surveys. The district, taluka and village are selected once per session. After each survey the
  runner goes Back to the form and reloads it, which sends one request instead of the four-postback
  cascade (`form=reload` in the per-survey log). If that does not give a usable form it does a full
  cascade (`form=cascade`). Measured on 2026-10-14: the old runner took 35 s per survey (25.5 s fetch).
  The new runner took 17 s with a full cascade on every survey (11 s fetch). The reload path should
  be faster still, but it had not been timed against the live site yet. At 11 to 17 s per survey
  plus the pauses, a 2,341-survey village takes roughly 10 to 14 hours.
- **iRCMS:** about 7 surveys a minute. Bhalej takes about 6 hours.

Run one village at a time per portal.

## Nothing ingests `output/` into `land.db`

This is deliberate. `packages/sync/land.mjs` fetches straight into the DB and has no command
that imports `output/`. If 2,300 surveys were ingested, `land.mjs fetch` and `watch` would
queue old 7/12 scans and iRCMS orders for every one of them, and `push` would sync all of it
to the phone. Whether that is wanted needs a decision before anyone builds an importer. Until
then `output/` is analysis input only.

## AnyRoR deed table: substring matches

The deed search matches the survey number as a **substring**. The `deeds` list in
`anyror_<Village>_<TOKEN>.json` therefore holds deeds for every survey whose number contains
that string. Survey `1` returned 227 rows, belonging to 404/1, 489/1, 86/1 and many others.

Consumers must attribute each deed row by its own survey column and must not assume the rows
belong to the survey the file is named after. The same applies to counts and totals: a
per-file deed count is not a per-survey deed count.

## Old-to-new survey map and monthly mutations (record types 5 and 7)

`run-village-oldnew.mjs` (type 5, NEW SURVEY NO FROM OLD FOR PROMULGATED VILLAGE) and
`run-village-mutations.mjs` (type 7, ENTRY LIST BY MONTH-YEAR) use the same profile,
`.chrome-profile-anyror-auto`, as the village loop. **They must never run while a village loop,
the watchdog, or any AnyRoR runner is alive.** Each checks before it opens a browser and exits 2
listing what it found: a held `output/_village-state/*.loop.lock`, a live `village-loop.sh`,
`village-watchdog.sh` (it starts loops on its own), `run-village-*.mjs`, `run-anyror-auto.mjs`,
`run-bhalej-full.mjs`, `fetch-deeds.mjs`, `land.mjs`, or a Chrome on the profile. Stop the watchdog
first (`pkill -f village-watchdog.sh`), let the loop finish, then run them one at a time.

Pacing is the village runner's: record type, district, taluka and village once per session,
Back + reload for the form, 300–600 ms after every page change, 4–7 s between targets, at most 3
captcha tries per target, exit 3 on the first WAF block page with no retry. Old-to-new: run
sessions of `--max=300` with 15–25 minutes between them. Mutations: once a month, last 3 months.

```bash
node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --dry --max=1        # form + captcha, no submit
node packages/captcha/runners/run-village-oldnew.mjs --name=Bhalej --max=300
node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --dry --months=2026-09
node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --diff            # monthly
node packages/captcha/runners/run-village-mutations.mjs --name=Bhalej --diff-only       # no browser
```

`--name` resolves codes through `data/catalog/village-codes.json`. Outputs:
`output/<Name>_oldnew/oldnew_<Name>.json`, `output/<Name>_mutations/<YYYY-MM>.json` (older
versions in `_history/`), every page as served under `pages/`. State:
`output/_village-state/{oldnew,mutations}-<Name>.json`. Exit 5 means the page did not match the
parser (saved under `pages/`, nothing written). Status and open items:
`docs/handoff-oldnew-mutations.md`.
