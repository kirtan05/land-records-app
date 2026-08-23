import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

describe("schema", () => {
  // D1 enforces foreign keys, unlike bare SQLite. job.requested_by and
  // object.device_id both reference device(id), so the referent has to exist.
  beforeAll(async () => {
    await env.DB.prepare(
      "INSERT INTO device (id, label, role, token_hash, created_at) VALUES ('dev1', 'dev1', 'worker', 'x', 1)",
    ).run();
  });

  it("creates the three core tables", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all<{ name: string }>();
    const names = results.map((r) => r.name);
    expect(names).toContain("device");
    expect(names).toContain("job");
    expect(names).toContain("object");
  });

  it("enforces one job per survey_uid", async () => {
    await env.DB.prepare(
      "INSERT INTO job (id, survey_uid, state, requested_by, attempts, created_at, updated_at) VALUES (?1, ?2, 'pending', 'dev1', 0, 1, 1)",
    ).bind("j1", "gj:15:03:029/221_P").run();

    await expect(
      env.DB.prepare(
        "INSERT INTO job (id, survey_uid, state, requested_by, attempts, created_at, updated_at) VALUES (?1, ?2, 'pending', 'dev1', 0, 1, 1)",
      ).bind("j2", "gj:15:03:029/221_P").run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("gives objects a monotonic seq usable as a manifest cursor", async () => {
    await env.DB.prepare(
      "INSERT INTO object (key, kind, size, device_id, created_at) VALUES ('blobs/aaa', 'blob', 10, 'dev1', 1)",
    ).run();
    await env.DB.prepare(
      "INSERT INTO object (key, kind, size, device_id, created_at) VALUES ('blobs/bbb', 'blob', 10, 'dev1', 1)",
    ).run();

    const { results } = await env.DB.prepare(
      "SELECT key, seq FROM object ORDER BY seq",
    ).all<{ key: string; seq: number }>();
    expect(results[1].seq).toBeGreaterThan(results[0].seq);
  });
});
