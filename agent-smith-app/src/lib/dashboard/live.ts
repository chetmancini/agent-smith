import { randomUUID } from "node:crypto";
import { sessionKey, watchProject } from "../store";
import { watchEvents } from "../watch";
import type { Scope } from "./model";
import { monitorCapacity, type MonitorEvent } from "./feed";

// The browser gets only projected events and a process-local channel number.
// Scope the server before sending any data, even when the browser clears its filters.
export async function serveDashboard(html: string, scope: Scope, launch: (url: string) => void) {
  const path = `/${randomUUID()}/`;
  const events: MonitorEvent[] = [];
  const ids = new Map<string, number>();
  let seq = 0;
  const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, listener) {
      const url = new URL(req.url);
      if (
        req.method !== "GET" ||
        req.headers.get("host") !== listener.url.host ||
        (req.headers.has("origin") && req.headers.get("origin") !== listener.url.origin)
      )
        return new Response(null, { status: 403 });
      if (url.pathname === path)
        return new Response(html, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
      if (url.pathname !== `${path}signals`) return new Response(null, { status: 404 });
      const after = Number(req.headers.get("x-smith-after")) || 0;
      return Response.json(events.slice(Math.max(0, events.length + after - seq)), { headers });
    },
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, stop);
  try {
    launch(server.url.origin + path);
    const day = 86400000;
    const since = scope.days ? new Date(Date.now() - (scope.days - 1) * day).toISOString().slice(0, 10) : undefined;
    for await (const event of watchEvents(undefined, {
      tool: scope.tool,
      project: scope.project,
      since,
      tail: monitorCapacity,
      pollMs: 500,
      signal: controller.signal,
    })) {
      const at = Date.parse(event.ts);
      const key = sessionKey(event);
      const id = ids.get(key) ?? ids.size + 1;
      ids.set(key, id);
      const op = event.metadata.tool_name;
      events.push({
        seq: ++seq,
        id,
        at,
        agent: event.tool,
        project: watchProject(event) ?? "",
        kind: event.event_type,
        operation: typeof op === "string" && /^[\w.-]{1,64}$/.test(op) ? op : "",
      });
      if (events.length > monitorCapacity) events.shift();
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
    await server.stop(true);
  }
  return 0;
}
