import { error, json } from "./http";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
    const method = request.method.toUpperCase();

    if (method === "GET" && path === "/land-canary/ping") {
      return json({ ok: true, worker: "land-worker" });
    }

    return error("not found", 404);
  },
} satisfies ExportedHandler<Env>;
