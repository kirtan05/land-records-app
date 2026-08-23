import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// The /land-canary/* route that proved Workers-route precedence over the Pages
// site is gone (it did its job on 2026-08-23). What remains is the contract the
// runbook's post-deploy check relies on: /land/* answers in the Worker's JSON
// error shape, never the Pages site's HTML.
describe("routing", () => {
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
