import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { resolvePaths } from "../paths";
import { watchEvents } from "../watch-stream";
import { collectLiveDashboard } from "./data";
import { createMonitorBuffer, incidentBatch } from "./evidence";
import { monitorCapacity } from "./feed";
import { telemetryHealth } from "./health";
import { renderHtml } from "./html";
import type { Scope } from "./model";

// The browser gets only projected events and a process-local channel number.
// Scope the server before sending any data, even when the browser clears its filters.
export async function serveDashboard(scope: Scope, details: boolean, launch: (url: string) => void) {
  const instance = randomUUID();
  let retryAt = 0;
  const path = `/${randomUUID()}/`;
  const monitor = createMonitorBuffer(monitorCapacity);
  const refresh = () => ({ ...collectLiveDashboard(scope, details, monitor.channelFor), revision: monitor.sequence });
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
      if (url.pathname === `${path}incidents`) {
        if (req.headers.get("x-smith-snapshot") !== report.snapshot.generatedAt)
          return new Response(null, { status: 409 });
        try {
          const batch = incidentBatch(report, instance, req.headers.get("x-smith-sessions") ?? "");
          if (!batch) return new Response(null, { status: 404 });
          const tagged = { ...headers, ETag: batch.tag };
          if (req.headers.get("if-none-match") === batch.tag)
            return new Response(null, { status: 304, headers: tagged });
          return Response.json(batch.read(), { headers: tagged });
        } catch {
          return new Response(null, { status: 503 });
        }
      }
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
      if (monitor.sequence !== report.revision && Date.now() >= retryAt) {
        retryAt = Date.now() + 5000;
        try {
          report = refresh();
        } catch {
          // Keep the previous snapshot while SQLite is busy.
        }
      }
      const after = Number(req.headers.get("x-smith-after")) || 0;
      return Response.json(monitor.after(after), {
        headers: { ...headers, "X-Smith-Revision": String(report.revision), "X-Smith-Instance": instance },
      });
    },
  });
  const controller = new AbortController();
  const db = new Database(resolvePaths().dbFile, { readonly: true });
  const stop = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, stop);
  try {
    const project = db.query<{ project: string | null }, [string, string]>(
      "SELECT project FROM sessions WHERE tool=? AND session_id=?",
    );
    launch(server.url.origin + path);
    const day = 86400000;
    const since = scope.days ? new Date(Date.now() - (scope.days - 1) * day).toISOString().slice(0, 10) : undefined;
    for await (const event of watchEvents(undefined, {
      tool: scope.tool,
      project: scope.project,
      sessionProject: (tool, id) => project.get(tool, id)?.project ?? null,
      since,
      tail: monitorCapacity,
      pollMs: 500,
      signal: controller.signal,
    })) {
      monitor.record(event);
    }
  } finally {
    db.close();
    for (const signal of signals) process.off(signal, stop);
    await server.stop(true);
  }
  return 0;
}
