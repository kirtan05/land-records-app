# Runbook — `land-worker`

The control plane for land-records sync: the job queue, device auth, and presigned R2
URLs. Deployed to `kirtanjain.com/land/*` from `apps/land-worker/`.

Design: `docs/specs/2026-08-23-r2-sync-and-compute-offload-design.md`.
Plan it was built from: `docs/superpowers/plans/2026-08-23-land-sync-worker.md`.

Every command below runs from `apps/land-worker/`.

## What it owns

| Resource | Name | Notes |
|---|---|---|
| Worker | `land-worker` | routes `kirtanjain.com/land/*` only |
| D1 | `land-records` | `9d487df0-5573-4092-9610-74bfd6ecc39e` |
| R2 | `land-records` | bulk bytes; the Worker never proxies them |

**`spine` shares this zone** and owns `/users/*`, `/syncs/*`, `/api/*`. Never add those
patterns here. A bad land-records deploy must not take down the reading page.

## Secrets

Set with `npx wrangler secret put <NAME>` — write-only, never readable back.

| Secret | What it is |
|---|---|
| `AUTH_PEPPER` | HMAC key for stored device tokens. Rotating it invalidates **every** device token. |
| `ADMIN_TOKEN` | Guards `POST /land/devices`. The only gate on registration. |
| `R2_ACCOUNT_ID` | `d004bd3fa9e965ec95644afa0d6c34f5` — the S3 endpoint host. |
| `R2_ACCESS_KEY_ID` | R2 API token, scoped to Object Read & Write on `land-records` **only**. |
| `R2_SECRET_ACCESS_KEY` | Its secret. Shown once, at creation. |

Local copies live in `~/Desktop/projects/land-worker-secrets.txt` (mode 600, outside the
repo). Move them into a password manager; that file is a convenience, not a store.

`.dev.vars` (gitignored) holds *local development* values. It has a second job:
`wrangler types` reads it to put the secret names into the generated `Env`, so
`npm run typecheck` fails without it. Copy `.dev.vars.example` to create one.

## After every deploy

The `/land-canary/*` route was removed once route precedence was proven, so the standing
check is that `/land/*` answers with the Worker's JSON error shape rather than the Pages
site's HTML:

```fish
curl -s -w ' [%{http_code}]\n' https://kirtanjain.com/land/whoami
# expect: {"error":"unauthorized"} [401]

curl -s -o /dev/null -w '%{http_code}\n' https://kirtanjain.com/api/healthcheck
# expect: 200  — proves land-worker did not capture spine's routes
```

A 200 with HTML, or a Cloudflare 1101, means the deploy is wrong. Roll back with
`npx wrangler rollback`.

## Reading the queue

```fish
set TOKEN (grep '^DEVICE_TOKEN_LAPTOP=' ~/Desktop/projects/land-worker-secrets.txt | cut -d= -f2-)

curl -s "https://kirtanjain.com/land/jobs?state=failed"  -H "authorization: Bearer $TOKEN" | jq
curl -s "https://kirtanjain.com/land/jobs?state=pending" -H "authorization: Bearer $TOKEN" | jq
curl -s "https://kirtanjain.com/land/jobs"               -H "authorization: Bearer $TOKEN" | jq
```

`state` accepts `pending`, `done`, `failed`; anything else is a 400. The listing is the
200 newest by `created_at`.

**A stuck job** shows as `pending` with a `claimed_by` and a `claim_expires` in the past.
It becomes claimable again on its own — that is the design, not a fault. A job with
climbing `attempts` and a repeating `last_error` is the one worth looking at.

Re-open a failed job by re-announcing it (`POST /land/jobs` with the same `survey_uid`);
enqueue flips `failed` back to `pending`. A `done` job is deliberately left alone.

## Rotating a device token

Tokens are not recoverable. Rotation is: enroll a new id, then revoke the old row —
the row is kept as history, never deleted.

```fish
set ADMIN (grep '^ADMIN_TOKEN=' ~/Desktop/projects/land-worker-secrets.txt | cut -d= -f2-)

curl -s -X POST https://kirtanjain.com/land/devices \
  -H "x-admin-token: $ADMIN" -H 'content-type: application/json' \
  -d '{"id":"laptop-2","label":"Arch laptop","role":"worker"}'
# save the token from this response NOW; it is shown once

npx wrangler d1 execute land-records --remote \
  --command "UPDATE device SET revoked_at = unixepoch() WHERE id = 'laptop'"
```

Verify the old token is dead and the new one lives:

```fish
curl -s -o /dev/null -w '%{http_code}\n' https://kirtanjain.com/land/whoami -H "authorization: Bearer $OLD"  # 401
curl -s https://kirtanjain.com/land/whoami -H "authorization: Bearer $NEW"                                    # {"id":"laptop-2",…}
```

`role` is `worker` (may claim jobs) or `client` (may not). Dad's phone is a `client`: it
announces work, it never claims it.

## Logs

```fish
npx wrangler tail                      # live
npx wrangler tail --status error       # failures only
```

Observability is on with `head_sampling_rate: 1`, so the dashboard has the same events.

## Backups

```fish
npm run backup     # -> land-YYYY-MM-DD.sql, a full remote export
```

D1 holds the queue and the manifest, not the land records themselves — but losing the
manifest means clients cannot find anything in R2 without a `LIST`, which this design
never does. Back up before any migration.

## Migrations

```fish
npm run migrate:local     # apply to the local dev database
npm run migrate:remote    # apply to production
```

New migrations are `migrations/000N_*.sql`. Never edit an applied migration — add
another. `npm test` runs the whole suite against the migrated schema in real D1.

## Known gap

`ALLOW_REGISTRATION` is declared in `wrangler.jsonc` but **nothing reads it**.
`POST /land/devices` is gated by `ADMIN_TOKEN` alone. The var is either wired up or
deleted; until then, do not treat it as a control.
