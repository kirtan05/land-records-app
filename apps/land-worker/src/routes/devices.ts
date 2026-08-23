import { isAdmin, hashToken, newToken } from "../auth";
import { error, json } from "../http";

interface Body {
  id?: string;
  label?: string;
  role?: string;
}

export async function registerDevice(request: Request, env: Env): Promise<Response> {
  if (!isAdmin(request, env)) return error("unauthorized", 401);

  const body = (await request.json().catch(() => ({}))) as Body;
  const { id, label, role } = body;
  if (!id || !label) return error("id and label are required", 400);
  if (role !== "worker" && role !== "client") return error("role must be worker or client", 400);

  const token = newToken();
  const hash = await hashToken(env.AUTH_PEPPER, token);
  const now = Math.floor(Date.now() / 1000);

  try {
    await env.DB.prepare(
      "INSERT INTO device (id, label, role, token_hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
    )
      .bind(id, label, role, hash, now)
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return error("device already exists", 409);
    throw e;
  }

  // The only time the plaintext token is ever visible. It is not recoverable.
  return json({ id, token }, 201);
}
