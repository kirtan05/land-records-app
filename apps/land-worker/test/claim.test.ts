import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authed, enroll } from "./helpers";

let phone: { id: string; token: string };
let laptop: { id: string; token: string };

beforeAll(async () => {
  phone = await enroll("client");
  laptop = await enroll("worker");
});

async function enqueue(uid: string) {
  await SELF.fetch("https://land.test/land/jobs", {
    method: "POST",
    headers: authed(phone.token),
    body: JSON.stringify({ survey_uid: uid }),
  });
}

function claim(token: string) {
  return SELF.fetch("https://land.test/land/jobs/claim", {
    method: "POST",
    headers: authed(token),
  });
}

describe("POST /land/jobs/claim", () => {
  it("returns 204 when nothing is pending", async () => {
    const res = await claim(laptop.token);
    expect(res.status).toBe(204);
  });

  it("refuses a client device", async () => {
    await enqueue("gj:15:03:029/300");
    const res = await claim(phone.token);
    expect(res.status).toBe(403);
  });

  it("hands out the oldest pending job", async () => {
    await enqueue("gj:15:03:029/301");
    await env.DB.prepare("UPDATE job SET created_at = 1 WHERE survey_uid = 'gj:15:03:029/301'").run();
    await enqueue("gj:15:03:029/302");
    await env.DB.prepare("UPDATE job SET created_at = 2 WHERE survey_uid = 'gj:15:03:029/302'").run();

    const res = await claim(laptop.token);
    const body = (await res.json()) as { survey_uid: string };
    expect(body.survey_uid).toBe("gj:15:03:029/301");
  });

  // The reason this endpoint exists at all. With an advisory claim, two
  // concurrent workers can both believe they hold the same job.
  it("gives one job to exactly one of N concurrent claimers", async () => {
    await env.DB.prepare("DELETE FROM job").run();
    await enqueue("gj:15:03:029/400");

    const results = await Promise.all(
      Array.from({ length: 8 }, () => claim(laptop.token)),
    );
    const wins = results.filter((r) => r.status === 200);
    expect(wins.length).toBe(1);
    expect(results.filter((r) => r.status === 204).length).toBe(7);
  });

  it("increments attempts and sets an expiry", async () => {
    await env.DB.prepare("DELETE FROM job").run();
    await enqueue("gj:15:03:029/401");
    await claim(laptop.token);

    const row = await env.DB.prepare(
      "SELECT attempts, claimed_by, claim_expires FROM job WHERE survey_uid = 'gj:15:03:029/401'",
    ).first<{ attempts: number; claimed_by: string; claim_expires: number }>();
    expect(row?.attempts).toBe(1);
    expect(row?.claimed_by).toBe(laptop.id);
    expect(row?.claim_expires).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  // A laptop that dies mid-job must release its work by timeout, not by
  // anyone noticing.
  it("reclaims a job whose claim has expired", async () => {
    await env.DB.prepare("DELETE FROM job").run();
    await enqueue("gj:15:03:029/402");
    await claim(laptop.token);
    expect((await claim(laptop.token)).status).toBe(204);

    await env.DB.prepare("UPDATE job SET claim_expires = 1 WHERE survey_uid = 'gj:15:03:029/402'").run();

    const res = await claim(laptop.token);
    expect(res.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT attempts FROM job WHERE survey_uid = 'gj:15:03:029/402'",
    ).first<{ attempts: number }>();
    expect(row?.attempts).toBe(2);
  });
});
