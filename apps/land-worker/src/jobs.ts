/** Deterministic job id, so the same survey always maps to the same row. */
async function jobId(surveyUid: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(surveyUid));
  let hex = "";
  for (const byte of new Uint8Array(digest).slice(0, 12)) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export interface EnqueueResult {
  id: string;
  state: string;
  created: boolean;
}

/**
 * Idempotent on survey_uid. The phone re-announces every still-pending survey
 * on each sync tick (spec §1), so this is called repeatedly for the same
 * survey and must converge on one row.
 *
 * A 'failed' job re-opens — a retry is the point of re-announcing. A 'done'
 * job does not: the record already exists, and re-fetching would tombstone
 * links for nothing.
 */
export async function enqueue(
  env: Env,
  deviceId: string,
  surveyUid: string,
): Promise<EnqueueResult> {
  const id = await jobId(surveyUid);
  const now = Math.floor(Date.now() / 1000);

  const existing = await env.DB.prepare("SELECT id, state FROM job WHERE survey_uid = ?1")
    .bind(surveyUid)
    .first<{ id: string; state: string }>();

  if (existing) {
    if (existing.state === "failed") {
      await env.DB.prepare(
        "UPDATE job SET state = 'pending', claimed_by = NULL, claim_expires = NULL, updated_at = ?2 WHERE id = ?1",
      )
        .bind(existing.id, now)
        .run();
      return { id: existing.id, state: "pending", created: false };
    }
    return { id: existing.id, state: existing.state, created: false };
  }

  await env.DB.prepare(
    "INSERT INTO job (id, survey_uid, state, requested_by, attempts, created_at, updated_at) " +
      "VALUES (?1, ?2, 'pending', ?3, 0, ?4, ?4)",
  )
    .bind(id, surveyUid, deviceId, now)
    .run();

  return { id, state: "pending", created: true };
}

export interface ClaimedJob {
  id: string;
  survey_uid: string;
}

/**
 * Atomically take the oldest claimable job, or return null.
 *
 * This is ONE statement on purpose. A read-then-write version passes every
 * sequential test and then hands the same job to two workers under concurrency,
 * which is exactly the failure the D1-backed queue exists to prevent. The
 * subselect picks the candidate and the outer UPDATE re-checks the predicate,
 * so a row claimed between the two is simply not matched.
 *
 * A claim whose expiry has passed is claimable again: a worker that dies
 * mid-job releases it by timeout rather than by anyone noticing.
 */
export async function claim(
  env: Env,
  deviceId: string,
  ttlSeconds: number,
): Promise<ClaimedJob | null> {
  const now = Math.floor(Date.now() / 1000);

  const row = await env.DB.prepare(
    `UPDATE job
        SET claimed_by = ?1,
            claim_expires = ?2,
            attempts = attempts + 1,
            updated_at = ?3
      WHERE id = (
              SELECT id FROM job
               WHERE state = 'pending'
                 AND (claimed_by IS NULL OR claim_expires IS NULL OR claim_expires < ?3)
               ORDER BY created_at, id
               LIMIT 1
            )
        AND state = 'pending'
        AND (claimed_by IS NULL OR claim_expires IS NULL OR claim_expires < ?3)
    RETURNING id, survey_uid`,
  )
    .bind(deviceId, now + ttlSeconds, now)
    .first<ClaimedJob>();

  return row ?? null;
}

/**
 * Mark a job done. Returns "not_holder" if the caller does not hold its claim —
 * a worker whose claim expired must not be able to overwrite the result of
 * whoever legitimately took over.
 */
export async function complete(
  env: Env,
  deviceId: string,
  jobId: string,
  lamport: number,
): Promise<"ok" | "not_found" | "not_holder"> {
  const row = await env.DB.prepare("SELECT claimed_by FROM job WHERE id = ?1")
    .bind(jobId)
    .first<{ claimed_by: string | null }>();
  if (!row) return "not_found";
  if (row.claimed_by !== deviceId) return "not_holder";

  await env.DB.prepare(
    "UPDATE job SET state = 'done', done_lamport = ?2, claim_expires = NULL, updated_at = ?3 WHERE id = ?1",
  )
    .bind(jobId, lamport, Math.floor(Date.now() / 1000))
    .run();
  return "ok";
}

/** Record a failure and release the claim so the job can be retried. */
export async function fail(
  env: Env,
  deviceId: string,
  jobId: string,
  message: string,
): Promise<"ok" | "not_found" | "not_holder"> {
  const row = await env.DB.prepare("SELECT claimed_by FROM job WHERE id = ?1")
    .bind(jobId)
    .first<{ claimed_by: string | null }>();
  if (!row) return "not_found";
  if (row.claimed_by !== deviceId) return "not_holder";

  await env.DB.prepare(
    "UPDATE job SET state = 'failed', last_error = ?2, claimed_by = NULL, claim_expires = NULL, updated_at = ?3 WHERE id = ?1",
  )
    .bind(jobId, message.slice(0, 500), Math.floor(Date.now() / 1000))
    .run();
  return "ok";
}

export interface JobRow {
  id: string;
  survey_uid: string;
  state: string;
  attempts: number;
  claimed_by: string | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

/** Inspection. This is what makes a stuck job queryable instead of invisible. */
export async function listJobs(env: Env, state?: string): Promise<JobRow[]> {
  const sql =
    "SELECT id, survey_uid, state, attempts, claimed_by, last_error, created_at, updated_at FROM job" +
    (state ? " WHERE state = ?1" : "") +
    " ORDER BY created_at DESC LIMIT 200";
  const stmt = state ? env.DB.prepare(sql).bind(state) : env.DB.prepare(sql);
  const { results } = await stmt.all<JobRow>();
  return results;
}
