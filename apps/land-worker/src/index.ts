import { authenticate } from "./auth";
import { error, json } from "./http";
import { registerDevice } from "./routes/devices";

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

    return error("not found", 404);
  },
} satisfies ExportedHandler<Env>;
