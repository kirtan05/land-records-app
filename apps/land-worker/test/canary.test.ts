import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("canary", () => {
  it("responds to a ping", async () => {
    const res = await SELF.fetch("https://land.test/land-canary/ping");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, worker: "land-worker" });
  });

  it("404s an unknown path with the standard error shape", async () => {
    const res = await SELF.fetch("https://land.test/land/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });
});
