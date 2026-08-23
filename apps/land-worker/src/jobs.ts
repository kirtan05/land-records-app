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
