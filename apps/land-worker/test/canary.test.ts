import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("canary", () => {
  it("responds to a ping", async () => {
    const res = await SELF.fetch("https://land.test/land-canary/ping");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, worker: "land-worker" });
  });

  it("404s an unknown path with the standard error shape", async () => {
    const res = await SELF.fetch("https://land.test/nope");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  // Everything under /land/ is behind the device gate, so an anonymous caller
  // gets 401 rather than 404 and learns nothing about which routes exist.
  it("401s an unknown /land path for an anonymous caller", async () => {
    const res = await SELF.fetch("https://land.test/land/nope");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
});
