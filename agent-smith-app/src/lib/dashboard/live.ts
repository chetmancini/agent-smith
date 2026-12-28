import { randomUUID } from "node:crypto";
import { sessionKey, watchProject } from "../store";
import { watchEvents } from "../watch";
import type { Snapshot } from "./model";
import { collectDashboard } from "./data";
import { renderHtml } from "./html";
import { monitorCapacity, type MonitorEvent } from "./feed";

// The browser gets only projected events and a process-local channel number.
// Scope the server before sending any data, even when the browser clears its filters.
export async function serveDashboard(snapshot: Snapshot, details: boolean, launch: (url: string) => void) {
  const { scope } = snapshot;
  const instance = randomUUID();
  let revision = 0;
  let retryAt = 0;
  const path = `/${randomUUID()}/`;
  const events: MonitorEvent[] = [];
  const ids = new Map<string, number>();
  let sessions = new Map<number, number>();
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
      if (url.pathname === `${path}replay`) {
        const channel = req.headers.has("x-smith-channel");
        const stale = channel
          ? req.headers.get("x-smith-instance") !== instance
          : req.headers.get("x-smith-snapshot") !== snapshot.generatedAt;
        if (stale) return new Response(null, { status: 409 });
        const key = req.headers.get(channel ? "x-smith-channel" : "x-smith-session") ?? "";
        const id = channel ? sessions.get(Number(key)) : Number(key);
        const steps = /^[1-9]\d*$/.test(key) && id ? snapshot.replay?.[id] : undefined;
        return steps ? Response.json(steps, { headers }) : new Response(null, { status: 404 });
      }
      const report = { ...snapshot, replay: undefined };
      if (url.pathname === `${path}snapshot`) return Response.json(report, { headers });
      if (url.pathname === path)
        return new Response(renderHtml(report, true), {
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
        });
      if (url.pathname !== `${path}signals`) return new Response(null, { status: 404 });
      if (seq !== revision && Date.now() >= retryAt) {
        retryAt = Date.now() + 5000;
        try {
          const links = new Map<number, number>();
          snapshot = collectDashboard(undefined, scope, details, true, { ids, sessions: links });
          sessions = links;
          revision = seq;
        } catch {
          // Keep the previous snapshot while SQLite is busy.
        }
      }
      const after = Number(req.headers.get("x-smith-after")) || 0;
      return Response.json(events.slice(Math.max(0, events.length + after - seq)), {
        headers: { ...headers, "X-Smith-Revision": String(revision), "X-Smith-Instance": instance },
      });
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
