import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authed, enroll } from "./helpers";

let phone: { id: string; token: string };
let laptop: { id: string; token: string };
let other: { id: string; token: string };

beforeAll(async () => {
  phone = await enroll("client");
  laptop = await enroll("worker");
  other = await enroll("worker");
});

async function freshClaim(uid: string) {
  await SELF.fetch("https://land.test/land/jobs", {
    method: "POST",
    headers: authed(phone.token),
    body: JSON.stringify({ survey_uid: uid }),
  });
  const res = await SELF.fetch("https://land.test/land/jobs/claim", {
    method: "POST",
    headers: authed(laptop.token),
  });
  return (await res.json()) as { id: string; survey_uid: string };
}

function done(token: string, id: string, body: unknown) {
  return SELF.fetch(`https://land.test/land/jobs/${id}/done`, {
    method: "POST",
    headers: authed(token),
    body: JSON.stringify(body),
  });
}

describe("job completion", () => {
  it("marks a claimed job done and records the lamport", async () => {
    const job = await freshClaim("gj:15:03:029/500");
    const res = await done(laptop.token, job.id, { lamport: 42 });
    expect(res.status).toBe(200);

    const row = await env.DB.prepare("SELECT state, done_lamport FROM job WHERE id = ?1")
      .bind(job.id)
      .first<{ state: string; done_lamport: number }>();
    expect(row?.state).toBe("done");
    expect(row?.done_lamport).toBe(42);
  });

  // Otherwise a worker whose claim expired could overwrite the result of the
  // worker that legitimately took over.
  it("refuses completion from a device that does not hold the claim", async () => {
    const job = await freshClaim("gj:15:03:029/501");
    const res = await done(other.token, job.id, { lamport: 1 });
    expect(res.status).toBe(409);

    const row = await env.DB.prepare("SELECT state FROM job WHERE id = ?1")
      .bind(job.id)
      .first<{ state: string }>();
    expect(row?.state).toBe("pending");
  });

  it("requires a numeric lamport", async () => {
    const job = await freshClaim("gj:15:03:029/502");
    const res = await done(laptop.token, job.id, { lamport: "forty-two" });
    expect(res.status).toBe(400);
  });

  it("404s an unknown job", async () => {
    const res = await done(laptop.token, "deadbeefdeadbeefdeadbeef", { lamport: 1 });
    expect(res.status).toBe(404);
  });

  it("records a failure with its message and frees the claim", async () => {
    const job = await freshClaim("gj:15:03:029/503");
    const res = await SELF.fetch(`https://land.test/land/jobs/${job.id}/fail`, {
      method: "POST",
      headers: authed(laptop.token),
      body: JSON.stringify({ error: "captcha rejected twice" }),
    });
    expect(res.status).toBe(200);

    const row = await env.DB.prepare(
      "SELECT state, last_error, claimed_by FROM job WHERE id = ?1",
    )
      .bind(job.id)
      .first<{ state: string; last_error: string; claimed_by: string | null }>();
    expect(row?.state).toBe("failed");
    expect(row?.last_error).toBe("captcha rejected twice");
    expect(row?.claimed_by).toBeNull();
  });
});

describe("GET /land/jobs", () => {
  it("lists jobs filtered by state", async () => {
    await freshClaim("gj:15:03:029/600");
    const res = await SELF.fetch("https://land.test/land/jobs?state=pending", {
      headers: authed(phone.token),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: Array<{ state: string }> };
    expect(body.jobs.length).toBeGreaterThan(0);
    expect(body.jobs.every((j) => j.state === "pending")).toBe(true);
  });
});
