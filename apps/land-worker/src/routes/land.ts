import { authenticate, type Device } from "../auth";
import { error, json } from "../http";
import { claim, complete, enqueue, fail, listJobs } from "../jobs";
import {
  isSignableKey,
  manifestSince,
  registerObject,
  validateEntry,
  type ObjectEntry,
  type ObjectKind,
} from "../manifest";
import { presign } from "../presign";

export async function requireDevice(
  request: Request,
  env: Env,
): Promise<Device | Response> {
  const device = await authenticate(request, env);
  return device ?? error("unauthorized", 401);
}

export async function postJob(request: Request, env: Env, device: Device): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { survey_uid?: unknown };
  const surveyUid = body.survey_uid;
  if (typeof surveyUid !== "string" || surveyUid.length === 0) {
    return error("survey_uid is required", 400);
  }
  return json(await enqueue(env, device.id, surveyUid));
}

export async function postClaim(request: Request, env: Env, device: Device): Promise<Response> {
  // Only a 'worker' device may take jobs. Dad's phone announces work; it never
  // claims work on behalf of anyone else.
  if (device.role !== "worker") return error("device role may not claim jobs", 403);

  const ttl = Number(env.CLAIM_TTL_SECONDS);
  const job = await claim(env, device.id, ttl);
  return job ? json(job) : new Response(null, { status: 204 });
}

export async function postDone(
  request: Request,
  env: Env,
  device: Device,
  jobId: string,
): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { lamport?: unknown };
  if (typeof body.lamport !== "number" || !Number.isFinite(body.lamport)) {
    return error("lamport must be a number", 400);
  }
  const outcome = await complete(env, device.id, jobId, body.lamport);
  if (outcome === "not_found") return error("no such job", 404);
  if (outcome === "not_holder") return error("caller does not hold this claim", 409);
  return json({ ok: true });
}

export async function postFail(
  request: Request,
  env: Env,
  device: Device,
  jobId: string,
): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { error?: unknown };
  const message = typeof body.error === "string" ? body.error : "unspecified";
  const outcome = await fail(env, device.id, jobId, message);
  if (outcome === "not_found") return error("no such job", 404);
  if (outcome === "not_holder") return error("caller does not hold this claim", 409);
  return json({ ok: true });
}

export async function getJobs(url: URL, env: Env): Promise<Response> {
  const state = url.searchParams.get("state") ?? undefined;
  if (state && !["pending", "done", "failed"].includes(state)) {
    return error("unknown state", 400);
  }
  return json({ jobs: await listJobs(env, state) });
}

export async function postObject(request: Request, env: Env, device: Device): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as Partial<ObjectEntry>;
  const entry = {
    key: String(body.key ?? ""),
    kind: body.kind as ObjectKind,
    size: Number(body.size),
    lamport: body.lamport,
  };
  const problem = validateEntry(entry);
  if (problem) return error(problem, 400);
  return json(await registerObject(env, device.id, entry));
}

export async function getManifest(url: URL, env: Env): Promise<Response> {
  const since = Number(url.searchParams.get("since") ?? 0);
  if (!Number.isFinite(since) || since < 0) return error("since must be a non-negative number", 400);
  const limit = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1000);

  const objects = await manifestSince(env, since, limit);
  // When nothing is new the cursor must not move, so a client can poll safely.
  const cursor = objects.length > 0 ? objects[objects.length - 1].seq : since;
  return json({ objects, cursor });
}

export async function postPresign(request: Request, env: Env, _device: Device): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { key?: unknown; method?: unknown };
  const key = String(body.key ?? "");
  const method = body.method;

  if (method !== "GET" && method !== "PUT") return error("method must be GET or PUT", 400);
  if (!isSignableKey(key)) return error("key is outside the signable namespaces", 400);

  return json({
    url: await presign(env, key, method),
    expires_in: Number(env.PRESIGN_TTL_SECONDS),
  });
}
