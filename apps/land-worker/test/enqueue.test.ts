import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authed, enroll } from "./helpers";

const SURVEY = "gj:15:03:029/221_P";
let phone: { id: string; token: string };

beforeAll(async () => {
  phone = await enroll("client");
});

function post(token: string, survey_uid: unknown) {
  return SELF.fetch("https://land.test/land/jobs", {
    method: "POST",
    headers: authed(token),
    body: JSON.stringify({ survey_uid }),
  });
}

describe("POST /land/jobs", () => {
  it("rejects an unauthenticated caller", async () => {
    const res = await SELF.fetch("https://land.test/land/jobs", {
      method: "POST",
      body: JSON.stringify({ survey_uid: SURVEY }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects a missing survey_uid", async () => {
    const res = await post(phone.token, undefined);
    expect(res.status).toBe(400);
  });

  it("creates a pending job", async () => {
    const res = await post(phone.token, SURVEY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string; created: boolean };
    expect(body.state).toBe("pending");
    expect(body.created).toBe(true);
  });

  // The phone re-announces every still-PENDING survey on each sync tick
  // (spec §1). That must never accumulate duplicate jobs.
  it("is idempotent on re-announce", async () => {
    const first = (await (await post(phone.token, SURVEY)).json()) as { id: string; created: boolean };
    const second = (await (await post(phone.token, SURVEY)).json()) as { id: string; created: boolean };
    expect(second.id).toBe(first.id);
    expect(second.created).toBe(false);

    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM job WHERE survey_uid = ?1",
    ).bind(SURVEY).first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it("re-opens a failed job instead of creating a second one", async () => {
    const uid = "gj:15:03:029/222_1";
    const first = (await (await post(phone.token, uid)).json()) as { id: string };
    await env.DB.prepare("UPDATE job SET state = 'failed' WHERE id = ?1").bind(first.id).run();

    const again = (await (await post(phone.token, uid)).json()) as { id: string; state: string };
    expect(again.id).toBe(first.id);
    expect(again.state).toBe("pending");
  });

  it("leaves a done job alone", async () => {
    const uid = "gj:15:03:029/223";
    const first = (await (await post(phone.token, uid)).json()) as { id: string };
    await env.DB.prepare("UPDATE job SET state = 'done' WHERE id = ?1").bind(first.id).run();

    const again = (await (await post(phone.token, uid)).json()) as { state: string };
    expect(again.state).toBe("done");
  });
});
