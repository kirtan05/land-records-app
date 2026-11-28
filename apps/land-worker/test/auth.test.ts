import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hashToken } from "../src/auth";

const ADMIN = { "x-admin-token": "test-admin-token" };

async function enroll(id: string, role = "worker") {
  const res = await SELF.fetch("https://land.test/land/devices", {
    method: "POST",
    headers: { ...ADMIN, "content-type": "application/json" },
    body: JSON.stringify({ id, label: id, role }),
  });
  return { res, body: (await res.json()) as { id: string; token: string } };
}

describe("device registration", () => {
  it("rejects an unauthenticated caller", async () => {
    const res = await SELF.fetch("https://land.test/land/devices", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "x", label: "x", role: "worker" }),
    });
    expect(res.status).toBe(401);
  });

  it("issues a token and stores only its hash", async () => {
    const { res, body } = await enroll("laptop-a");
    expect(res.status).toBe(201);
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);

    const row = await env.DB.prepare("SELECT token_hash FROM device WHERE id = 'laptop-a'")
      .first<{ token_hash: string }>();
    expect(row?.token_hash).toBe(await hashToken("test-pepper-not-a-real-secret", body.token));
    // The plaintext token must never be recoverable from the database.
    expect(row?.token_hash).not.toBe(body.token);
  });

  it("refuses a duplicate device id", async () => {
    await enroll("laptop-b");
    const { res } = await enroll("laptop-b");
    expect(res.status).toBe(409);
  });
});

describe("authenticate", () => {
  it("accepts a valid bearer token", async () => {
    const { body } = await enroll("laptop-c");
    const res = await SELF.fetch("https://land.test/land/whoami", {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "laptop-c", role: "worker" });
  });

  it("rejects a wrong token", async () => {
    await enroll("laptop-d");
    const res = await SELF.fetch("https://land.test/land/whoami", {
      headers: { authorization: `Bearer ${"0".repeat(64)}` },
    });
    expect(res.status).toBe(401);
  });

  it("rejects a revoked device", async () => {
    const { body } = await enroll("laptop-e");
    await env.DB.prepare("UPDATE device SET revoked_at = 1 WHERE id = 'laptop-e'").run();
    const res = await SELF.fetch("https://land.test/land/whoami", {
      headers: { authorization: `Bearer ${body.token}` },
    });
    expect(res.status).toBe(401);
  });
});
