import { Database } from "bun:sqlite";
import { resolvePaths } from "../paths";
import { createHash, randomUUID } from "node:crypto";
import type { AgentSmithEvent } from "../events";
import { telemetryHealth } from "./health";
import { sessionKey, watchProject } from "../store";
import { watchEvents } from "../watch";
import type { Scope } from "./model";
import { collectLiveDashboard, safeLabel } from "./data";
import { renderHtml } from "./html";
import { monitorCapacity, type MonitorEvent } from "./feed";

function monitorEvidence(capacity = monitorCapacity) {
  const labels = new Map<string, { first: number; last: number }>();
  const string = (value: unknown) => (typeof value === "string" ? value : "");
  const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return (event: AgentSmithEvent, id: number, project: string, seq: number) => {
    const meta = event.metadata;
    const failure = event.event_type === "tool_failure" || event.event_type === "command_failure";
    const toolEvent = failure || event.event_type === "tool_attempt" || event.event_type === "tool_success";
    const raw = string(failure ? meta.tool_use_id : meta.retry_of);
    const label = (field: string, value: string) => {
      if (!value) return 0;
      const key = JSON.stringify([id, project, field, value]);
      const first = labels.get(key)?.first ?? seq;
      labels.delete(key);
      labels.set(key, { first, last: seq });
      return first;
    };
    const call = toolEvent && raw ? label("call", hash(raw)) : 0;
    const command = string(meta.command);
    const path = string(meta.file_path);
    const target = toolEvent && (command || path) ? label("target", hash(command, path)) : 0;
    const error = string(meta.error);
    const stderr = string(meta.stderr_snippet);
    const code = typeof meta.exit_code === "number" ? String(meta.exit_code) : string(meta.exit_code);
    const signature =
      failure && (error || stderr || (code && target)) ? label("failure", hash(error, stderr, code)) : 0;
    // Insertion order tracks last use. A single hit can own several labels.
    for (const [key, ref] of labels) {
      if (ref.last > seq - capacity) break;
      labels.delete(key);
    }

    return { call, target, signature };
  };
}

const incidentKinds = new Set([
  "session_start",
  "session_stop",
  "session_end",
  "session_error",
  "stop_failure",
  "tool_attempt",
  "tool_failure",
  "command_failure",
  "tool_success",
  "test_failure_loop",
  "test_recovered",
  "permission_granted",
  "permission_denied",
  "permission_auto_denied",
  "context_compression",
]);

// Reuse the published tapes and look up private metadata only on demand.
function incidentEvidence(report: ReturnType<typeof collectLiveDashboard>, keys: string[]) {
  const db = new Database(resolvePaths().dbFile, { readonly: true });
  try {
    const metadata = db.query<{ metadata: string }, [number]>("SELECT metadata FROM events WHERE id=?");
    return db.transaction(() =>
      keys.map((key) => {
        const id = Number(key);
        const ids = report.eventIds.get(id);
        const agent = report.snapshot.activity.find((row) => row.id === id)?.tool;
        if (!ids || !agent) throw Error("Missing session");
        const evidence = monitorEvidence(Infinity);
        const events: MonitorEvent[] = [];
        for (const [index, [ts, project, kind, operation]] of report.replay[id].entries()) {
          if (!incidentKinds.has(kind)) continue;
          const record = metadata.get(ids[index]);
          if (!record) throw Error("Missing event");
          const event = { ts, session_id: "", tool: agent, event_type: kind, metadata: JSON.parse(record.metadata) };
          const seq = index + 1;
          events.push({
            seq,
            id,
            agent,
            project: project ?? "",
            at: Date.parse(ts),
            kind,
            operation,
            ...evidence(event, id, project ?? "", seq),
            compactionStart:
              (agent === "opencode" && kind === "context_compression" && event.metadata.trigger === "compacting") ||
              undefined,
          });
        }
        return events;
      }),
    )();
  } finally {
    db.close();
  }
}

// The browser gets only projected events and a process-local channel number.
// Scope the server before sending any data, even when the browser clears its filters.
export async function serveDashboard(scope: Scope, details: boolean, launch: (url: string) => void) {
  const instance = randomUUID();
  let retryAt = 0;
  const path = `/${randomUUID()}/`;
  const events: MonitorEvent[] = [];
  const ids = new Map<string, number>();
  const evidence = monitorEvidence();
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
      if (url.pathname === `${path}incidents`) {
        if (req.headers.get("x-smith-snapshot") !== report.snapshot.generatedAt)
          return new Response(null, { status: 409 });
        try {
          const keys = (req.headers.get("x-smith-sessions") ?? "").split(",");
          if (keys.length > 16 || keys.some((key) => !/^[1-9]\d*$/.test(key) || !report.replay[Number(key)]))
            return new Response(null, { status: 404 });
          const hash = createHash("sha256").update(instance);
          for (const key of keys) {
            const id = Number(key);
            hash.update(JSON.stringify([key, report.eventIds.get(id), report.replay[id].map((step) => step[1])]));
          }
          const tag = `"${hash.digest("hex")}"`;
          const tagged = { ...headers, ETag: tag };
          if (req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers: tagged });
          return Response.json(incidentEvidence(report, keys), { headers: tagged });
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
      seq++;
      events.push({
        seq,
        ...evidence(event, id, project, seq),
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
