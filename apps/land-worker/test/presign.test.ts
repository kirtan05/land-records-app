import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authed, enroll } from "./helpers";

let laptop: { id: string; token: string };
let phone: { id: string; token: string };

beforeAll(async () => {
  laptop = await enroll("worker");
  phone = await enroll("client");
});

function presign(body: unknown, token = laptop.token) {
  return SELF.fetch("https://land.test/land/presign", {
    method: "POST",
    headers: authed(token),
    body: JSON.stringify(body),
  });
}

const KEY = `blobs/${"e".repeat(64)}`;

describe("POST /land/presign", () => {
  it("signs a GET url with an expiry", async () => {
    const res = await presign({ key: KEY, method: "GET" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { url: string; expires_in: number };
    const url = new URL(body.url);
    expect(url.hostname).toBe("test-account.r2.cloudflarestorage.com");
    expect(url.pathname).toBe(`/land-records/${KEY}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]+$/);
    expect(body.expires_in).toBe(900);
  });

  it("signs a PUT url for a worker", async () => {
    const res = await presign({ key: KEY, method: "PUT" });
    expect(res.status).toBe(200);
  });

  // Dad's phone uploads its own marks, so it needs PUT too — but only a device
  // that exists. The point of the check is that role is enforced somewhere
  // deliberate rather than by accident.
  it("allows a client to request a GET url", async () => {
    const res = await presign({ key: KEY, method: "GET" }, phone.token);
    expect(res.status).toBe(200);
  });

  it("rejects an unknown method", async () => {
    const res = await presign({ key: KEY, method: "DELETE" });
    expect(res.status).toBe(400);
  });

  // A key outside the two known shapes must never be signable: a signed URL for
  // an arbitrary key is a write primitive into the whole bucket.
  it("rejects a key outside the known namespaces", async () => {
    const res = await presign({ key: "../secrets", method: "GET" });
    expect(res.status).toBe(400);
  });

  it("rejects an unauthenticated caller", async () => {
    const res = await SELF.fetch("https://land.test/land/presign", {
      method: "POST",
      body: JSON.stringify({ key: KEY, method: "GET" }),
    });
    expect(res.status).toBe(401);
  });
});
