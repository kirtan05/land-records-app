import { authenticate } from "./auth";
import { error, json } from "./http";
import { registerDevice } from "./routes/devices";
import {
  getJobs,
  getManifest,
  postClaim,
  postDone,
  postFail,
  postJob,
  postObject,
  postPresign,
  requireDevice,
} from "./routes/land";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const method = request.method.toUpperCase();

    if (method === "GET" && path === "/land-canary/ping") {
      return json({ ok: true, worker: "land-worker" });
    }

    if (method === "POST" && path === "/land/devices") {
      return registerDevice(request, env);
    }

    if (method === "GET" && path === "/land/whoami") {
      const device = await authenticate(request, env);
      return device ? json(device) : error("unauthorized", 401);
    }

    // /land/devices and /land/whoami are matched above, so they keep their own
    // auth handling; everything else under /land/ requires a device.
    if (path.startsWith("/land/")) {
      const device = await requireDevice(request, env);
      if (device instanceof Response) return device;

      if (method === "POST" && path === "/land/jobs") return postJob(request, env, device);
      if (method === "POST" && path === "/land/jobs/claim") return postClaim(request, env, device);
      if (method === "GET" && path === "/land/jobs") return getJobs(url, env);

      const doneMatch = path.match(/^\/land\/jobs\/([0-9a-f]{24})\/done$/);
      if (method === "POST" && doneMatch) return postDone(request, env, device, doneMatch[1]);

      const failMatch = path.match(/^\/land\/jobs\/([0-9a-f]{24})\/fail$/);
      if (method === "POST" && failMatch) return postFail(request, env, device, failMatch[1]);

      if (method === "POST" && path === "/land/objects") return postObject(request, env, device);
      if (method === "GET" && path === "/land/manifest") return getManifest(url, env);
      if (method === "POST" && path === "/land/presign") return postPresign(request, env, device);
    }

    return error("not found", 404);
  },
} satisfies ExportedHandler<Env>;
