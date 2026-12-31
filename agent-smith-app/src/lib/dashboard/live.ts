import { randomUUID } from "node:crypto";
import { telemetryHealth } from "./health";
import { sessionKey, watchProject } from "../store";
import { watchEvents } from "../watch";
import type { Scope } from "./model";
import { collectLiveDashboard, safeLabel } from "./data";
import { renderHtml } from "./html";
import { monitorCapacity, type MonitorEvent } from "./feed";

// The browser gets only projected events and a process-local channel number.
// Scope the server before sending any data, even when the browser clears its filters.
export async function serveDashboard(scope: Scope, details: boolean, launch: (url: string) => void) {
  const instance = randomUUID();
  let retryAt = 0;
  const path = `/${randomUUID()}/`;
  const events: MonitorEvent[] = [];
  const ids = new Map<string, number>();
  const calls = new Map<string, { first: number; last: number }>();
  let seq = 0;
  const refresh = () => ({ ...collectLiveDashboard(scope, details, ids), revision: seq });
  let report = refresh();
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
          : req.headers.get("x-smith-snapshot") !== report.snapshot.generatedAt;
        if (stale) return new Response(null, { status: 409 });
        const key = req.headers.get(channel ? "x-smith-channel" : "x-smith-session") ?? "";
        const id = channel ? report.sessions.get(Number(key)) : Number(key);
        const steps = /^[1-9]\d*$/.test(key) && id ? report.replay[id] : undefined;
        return steps
          ? Response.json(steps, { headers: { ...headers, "X-Smith-Revision": String(report.revision) } })
          : new Response(null, { status: 404 });
      }
      if (url.pathname === `${path}health`) return Response.json(telemetryHealth(report), { headers });
      if (url.pathname === `${path}snapshot`) return Response.json(report.snapshot, { headers });
      if (url.pathname === path)
        return new Response(renderHtml(report.snapshot, true), {
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
        });
      if (url.pathname !== `${path}signals`) return new Response(null, { status: 404 });
      if (seq !== report.revision && Date.now() >= retryAt) {
        retryAt = Date.now() + 5000;
        try {
          report = refresh();
        } catch {
          // Keep the previous snapshot while SQLite is busy.
        }
      }
      const after = Number(req.headers.get("x-smith-after")) || 0;
      return Response.json(events.slice(Math.max(0, events.length + after - seq)), {
        headers: { ...headers, "X-Smith-Revision": String(report.revision), "X-Smith-Instance": instance },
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
      const project = watchProject(event) ?? "";
      const raw = event.metadata.tool_use_id;
      const failure = event.event_type === "tool_failure" || event.event_type === "command_failure";
      let call = 0;
      if (failure && typeof raw === "string" && raw) {
        const key = JSON.stringify([id, project, raw]);
        call = calls.get(key)?.first ?? seq + 1;
        calls.delete(key);
        calls.set(key, { first: call, last: seq + 1 });
      }
      // Insertion order tracks the last reference. One event leaves per append.
      const oldest = calls.entries().next().value;
      if (oldest && oldest[1].last <= seq + 1 - monitorCapacity) calls.delete(oldest[0]);
      events.push({
        seq: ++seq,
        call,
        compactionStart:
          (event.tool === "opencode" &&
            event.event_type === "context_compression" &&
            event.metadata.trigger === "compacting") ||
          undefined,
        id,
        at,
        agent: event.tool,
        project,
        kind: event.event_type,
        operation: safeLabel(event.metadata.tool_name),
      });
      if (events.length > monitorCapacity) events.shift();
    }
  } finally {
    for (const signal of signals) process.off(signal, stop);
    await server.stop(true);
  }
  return 0;
}
