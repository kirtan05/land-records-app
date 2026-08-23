/**
 * The object manifest.
 *
 * This table is the whole reason clients never call R2 LIST (spec §2.1): LIST is
 * a Class A op and the only cost in the design that would scale with sync
 * frequency rather than with new data. D1 already knows what exists, so R2 is
 * addressed purely by key.
 *
 * The cursor is `seq`, never `created_at`. Two objects registered in the same
 * second must still be totally ordered, or a client resuming from a timestamp
 * silently skips one.
 */

export type ObjectKind = "blob" | "batch";

export interface ObjectEntry {
  key: string;
  kind: ObjectKind;
  size: number;
  lamport?: number;
}

export interface ObjectRow {
  seq: number;
  key: string;
  kind: string;
  size: number;
  device_id: string;
  lamport: number | null;
  created_at: number;
}

const BLOB_KEY = /^blobs\/[0-9a-f]{64}$/;
const BATCH_KEY = /^db\/[A-Za-z0-9_-]+\/\d+\.ndjson\.gz$/;

/** True if the key is one of the two namespaces this bucket permits. */
export function isSignableKey(key: string): boolean {
  return BLOB_KEY.test(key) || BATCH_KEY.test(key);
}

/** Validates that the key matches the kind. Returns an error message, or null. */
export function validateEntry(entry: ObjectEntry): string | null {
  if (!Number.isFinite(entry.size) || entry.size < 0) return "size must be a non-negative number";
  if (entry.kind === "blob") {
    if (!BLOB_KEY.test(entry.key)) return "blob key must be blobs/<sha256>";
    return null;
  }
  if (entry.kind === "batch") {
    if (!BATCH_KEY.test(entry.key)) return "batch key must be db/<device>/<lamport>.ndjson.gz";
    if (typeof entry.lamport !== "number") return "batch requires a lamport";
    return null;
  }
  return "kind must be blob or batch";
}

/**
 * Idempotent on key: blobs are content-addressed, so re-registering the same
 * sha256 is a no-op that must return the original seq rather than fail.
 */
export async function registerObject(
  env: Env,
  deviceId: string,
  entry: ObjectEntry,
): Promise<{ seq: number }> {
  const existing = await env.DB.prepare("SELECT seq FROM object WHERE key = ?1")
    .bind(entry.key)
    .first<{ seq: number }>();
  if (existing) return { seq: existing.seq };

  const row = await env.DB.prepare(
    "INSERT INTO object (key, kind, size, device_id, lamport, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING seq",
  )
    .bind(entry.key, entry.kind, entry.size, deviceId, entry.lamport ?? null, Math.floor(Date.now() / 1000))
    .first<{ seq: number }>();

  return { seq: row!.seq };
}

export async function manifestSince(env: Env, since: number, limit: number): Promise<ObjectRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT seq, key, kind, size, device_id, lamport, created_at FROM object WHERE seq > ?1 ORDER BY seq LIMIT ?2",
  )
    .bind(since, limit)
    .all<ObjectRow>();
  return results;
}
