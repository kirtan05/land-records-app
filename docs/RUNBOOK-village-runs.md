# Runbook: whole-village runs

Two runners fetch every survey in one village for the family's own analysis: AnyRoR
integrated records (`run-village-anyror.mjs`, driven by `village-loop.sh`) and iRCMS orders
(`run-village-ircms.mjs`). Both are slow, headed and single-session on purpose. Details of
each live in `packages/captcha/README.md`; this page is the operating guide. The examples use
Bhalej.

## Check status

```bash
node packages/captcha/runners/run-village-anyror.mjs --name=Bhalej --status   # no browser
tail -f output/village-anyror-Bhalej.log
tail -f output/village-loop-Bhalej.log                                        # loop + session console output
tail -f output/village-ircms-Bhalej.log
pgrep -af 'village-loop|run-village'
```

| | AnyRoR | iRCMS |
|---|---|---|
| Per-survey log | `output/village-anyror-<Name>.log` (tab-separated: time, raw survey, token, status, elapsed, note) | `output/village-ircms-<Village>.log` |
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

## A village other than Bhalej

AnyRoR takes numeric codes (the cascade's option values) plus a name used for file names:

```bash
node packages/captcha/runners/run-village-anyror.mjs --district=15 --taluka=03 --village=029 --name=Bharoda --max=3 --dry   # check first
setsid nohup packages/captcha/runners/village-loop.sh --district=15 --taluka=03 --village=029 --name=Bharoda >/dev/null 2>&1 &
```

Every loop argument is passed straight to the runner, so the loop takes the same flags.
Codes for a village are in the app's `assets/surveys/<district>_<taluka>_<village>.json` file names (Bhalej is `15_03_027`).

iRCMS takes names as the site spells them:

```bash
node packages/captcha/runners/run-village-ircms.mjs --district=ANAND --taluka=Umreth --village=Bhalej
```

Its survey list is the site's dropdown, cached in `data/catalog/village-surveys/`.

## How long it takes

- **AnyRoR:** about 43 s per survey. Sessions of 300 surveys, then a random 45 to 75 minute
  pause. Bhalej has 2,341 surveys, so roughly 1.5 days end to end.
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
