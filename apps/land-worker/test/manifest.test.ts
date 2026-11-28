import { SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { authed, enroll } from "./helpers";

let laptop: { id: string; token: string };

beforeAll(async () => {
  laptop = await enroll("worker");
});

function register(body: unknown, token = laptop.token) {
  return SELF.fetch("https://land.test/land/objects", {
    method: "POST",
    headers: authed(token),
    body: JSON.stringify(body),
  });
}

function manifest(since: number, token = laptop.token) {
  return SELF.fetch(`https://land.test/land/manifest?since=${since}`, {
    headers: authed(token),
  });
}

describe("object manifest", () => {
  it("registers a blob and returns its seq", async () => {
    const res = await register({ key: `blobs/${"a".repeat(64)}`, kind: "blob", size: 1234 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { seq: number };
    expect(body.seq).toBeGreaterThan(0);
  });

  it("rejects a key that does not match its kind", async () => {
    const res = await register({ key: "nonsense/x", kind: "blob", size: 1 });
    expect(res.status).toBe(400);
  });

  it("requires a lamport for a batch", async () => {
    const res = await register({ key: "db/laptop/7.ndjson.gz", kind: "batch", size: 10 });
    expect(res.status).toBe(400);
  });

  // Re-uploading a PDF already in the store must be free, not an error.
  it("is idempotent on key", async () => {
    const key = `blobs/${"b".repeat(64)}`;
    const first = (await (await register({ key, kind: "blob", size: 10 })).json()) as { seq: number };
    const second = (await (await register({ key, kind: "blob", size: 10 })).json()) as { seq: number };
    expect(second.seq).toBe(first.seq);
  });

  it("returns only objects after the cursor, in seq order", async () => {
    const before = (await (await manifest(0)).json()) as { objects: Array<{ seq: number }>; cursor: number };
    const cursor = before.cursor;

    await register({ key: `blobs/${"c".repeat(64)}`, kind: "blob", size: 1 });
    await register({ key: `blobs/${"d".repeat(64)}`, kind: "blob", size: 1 });

    const after = (await (await manifest(cursor)).json()) as {
      objects: Array<{ key: string; seq: number }>;
      cursor: number;
    };
    expect(after.objects.length).toBe(2);
    expect(after.objects[0].seq).toBeLessThan(after.objects[1].seq);
    expect(after.cursor).toBe(after.objects[1].seq);
  });

  it("returns an unchanged cursor when there is nothing new", async () => {
    const first = (await (await manifest(0)).json()) as { cursor: number };
    const second = (await (await manifest(first.cursor)).json()) as {
      objects: unknown[];
      cursor: number;
    };
    expect(second.objects).toEqual([]);
    expect(second.cursor).toBe(first.cursor);
  });
});
