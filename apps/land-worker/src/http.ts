export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Every error the Worker returns has this shape, so clients parse one thing. */
export function error(message: string, status: number): Response {
  return json({ error: message }, status);
}
