-- land-worker core schema — docs/specs/2026-08-23-r2-sync-and-compute-offload-design.md §2.
-- All timestamps are unix seconds on the SERVER clock. A device's clock is never trusted.

CREATE TABLE device (
  id          TEXT PRIMARY KEY,   -- caller-visible, e.g. "laptop", "dad-phone"
  label       TEXT NOT NULL,
  role        TEXT NOT NULL,      -- 'worker' (may claim jobs) | 'client' (may not)
  token_hash  TEXT NOT NULL,      -- HMAC-SHA-256(AUTH_PEPPER, bearer token)
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER             -- non-null = revoked; the row is kept as history
);

CREATE TABLE job (
  id            TEXT PRIMARY KEY,
  -- One job per survey, forever. This UNIQUE is what makes enqueue idempotent:
  -- the phone re-announces a still-PENDING survey on every sync tick (spec §1)
  -- and must not create a second job each time.
  survey_uid    TEXT NOT NULL UNIQUE,
  state         TEXT NOT NULL,    -- 'pending' | 'done' | 'failed'
  requested_by  TEXT NOT NULL REFERENCES device(id),
  claimed_by    TEXT REFERENCES device(id),
  claim_expires INTEGER,          -- unix seconds; past = reclaimable
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  done_lamport  INTEGER,          -- the batch that carries the result
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Serves the claim's inner SELECT: oldest pending first.
CREATE INDEX job_pending ON job (state, created_at);

-- The manifest. This table exists so clients never call R2 LIST (spec §2.1).
CREATE TABLE object (
  -- AUTOINCREMENT, not rowid reuse: `seq` is a cursor handed to clients, so a
  -- reused id would make a client silently skip an object.
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  key         TEXT NOT NULL UNIQUE,   -- 'blobs/<sha256>' | 'db/<device>/<lamport>.ndjson.gz'
  kind        TEXT NOT NULL,          -- 'blob' | 'batch'
  size        INTEGER NOT NULL,
  device_id   TEXT NOT NULL REFERENCES device(id),
  lamport     INTEGER,                -- batches only; NULL for blobs
  created_at  INTEGER NOT NULL
);
