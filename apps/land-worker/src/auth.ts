/**
 * Device authentication.
 *
 * The stored-credential pattern is copied from spine (HMAC-SHA-256 with a
 * pepper, constant-time compare, HMAC computed before the row lookup). The wire
 * format is deliberately NOT copied: spine's unsalted-MD5 `X-AUTH-KEY` is
 * inherited from the kosync protocol, and nothing constrains us here, so this
 * uses a random 256-bit bearer token.
 *
 * HMAC rather than argon2/bcrypt: a memory-hard KDF on every request exceeds the
 * Workers CPU budget, and the credential being protected is already a full-entropy
 * random token — it has no password to be guessed. The stored hash only needs to
 * survive a database dump, which a random single-purpose token survives fine.
 */

const encoder = new TextEncoder();

function toHex(buffer: ArrayBufferLike): string {
  let out = "";
  for (const byte of new Uint8Array(buffer)) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** HMAC-SHA-256(pepper, token), hex encoded. */
export async function hashToken(pepper: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(token)));
}

/** A fresh 256-bit token, hex encoded. */
export function newToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)).buffer);
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  // timingSafeEqual throws on a length mismatch. Both operands are fixed-width
  // SHA-256 hex, so a mismatch means malformed stored data, not a guess.
  if (left.byteLength !== right.byteLength) return false;
  return crypto.subtle.timingSafeEqual(left, right);
}

export interface Device {
  id: string;
  role: "worker" | "client";
}

/**
 * Returns the authenticated device, or null.
 *
 * The HMAC is computed before the row is read so an unknown device costs the
 * same as a known device with a wrong token.
 */
export async function authenticate(request: Request, env: Env): Promise<Device | null> {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  if (!token) return null;

  const expected = await hashToken(env.AUTH_PEPPER, token);
  const row = await env.DB.prepare(
    "SELECT id, role, token_hash, revoked_at FROM device WHERE token_hash = ?1",
  )
    .bind(expected)
    .first<{ id: string; role: string; token_hash: string; revoked_at: number | null }>();
  if (!row || row.revoked_at !== null) return null;

  return timingSafeEqualHex(row.token_hash, expected)
    ? { id: row.id, role: row.role as Device["role"] }
    : null;
}

/** Constant-time check of the admin secret guarding device registration. */
export function isAdmin(request: Request, env: Env): boolean {
  const given = request.headers.get("x-admin-token");
  if (!given || given.length !== env.ADMIN_TOKEN.length) return false;
  return timingSafeEqualHex(toHex(encoder.encode(given).buffer), toHex(encoder.encode(env.ADMIN_TOKEN).buffer));
}
