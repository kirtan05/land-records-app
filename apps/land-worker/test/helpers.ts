import { SELF } from "cloudflare:test";

const ADMIN = { "x-admin-token": "test-admin-token" };

let counter = 0;

/** Registers a fresh device and returns its id and plaintext token. */
export async function enroll(role: "worker" | "client" = "worker") {
  const id = `${role}-${++counter}`;
  const res = await SELF.fetch("https://land.test/land/devices", {
    method: "POST",
    headers: { ...ADMIN, "content-type": "application/json" },
    body: JSON.stringify({ id, label: id, role }),
  });
  if (res.status !== 201) throw new Error(`enroll failed: ${res.status}`);
  const body = (await res.json()) as { id: string; token: string };
  return body;
}

export function authed(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}
