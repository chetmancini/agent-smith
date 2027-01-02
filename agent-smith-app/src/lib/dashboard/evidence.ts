import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { AgentSmithEvent } from "../events";
import { resolvePaths } from "../paths";
import { sessionKey, watchProject } from "../store";
import { type collectLiveDashboard, safeLabel } from "./data";
import type { MonitorEvent } from "./feed";
import { incidentKinds, incidentPolicy } from "./incidents";

type LiveReport = ReturnType<typeof collectLiveDashboard>;

// Insertion order tracks last use. A single hit can own several labels.
function expire(entries: Map<string, { last: number }>, through: number) {
  for (const [key, ref] of entries) {
    if (ref.last > through) break;
    entries.delete(key);
  }
}

function monitorEvidence(capacity: number) {
  const labels = new Map<string, { first: number; last: number }>();
  const string = (value: unknown) => (typeof value === "string" ? value : "");
  const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return (hit: MonitorEvent, meta: AgentSmithEvent["metadata"]): MonitorEvent => {
    const { id, project, seq, kind, agent } = hit;
    const failure = kind === "tool_failure" || kind === "command_failure";
    const toolEvent = failure || kind === "tool_attempt" || kind === "tool_success";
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
    expire(labels, seq - capacity);
    const compactionStart =
      (agent === "opencode" && kind === "context_compression" && meta.trigger === "compacting") || undefined;
    return { ...hit, call, target, signature, compactionStart };
  };
}

export function createMonitorBuffer(capacity: number) {
  const channels = new Map<string, { id: number; last: number }>();
  const events: MonitorEvent[] = [];
  const evidence = monitorEvidence(capacity);
  let sequence = 0;
  let nextId = 0;
  return {
    get sequence() {
      return sequence;
    },
    channelFor: (key: string) => channels.get(key)?.id,
    after: (cursor: number) => events.slice(Math.max(0, events.length + cursor - sequence)),
    record(event: AgentSmithEvent) {
      const key = sessionKey(event);
      const id = channels.get(key)?.id ?? ++nextId;
      const seq = ++sequence;
      channels.delete(key);
      channels.set(key, { id, last: seq });
      expire(channels, seq - capacity);
      events.push(
        evidence(
          {
            seq,
            id,
            project: watchProject(event) ?? "",
            at: Date.parse(event.ts),
            agent: event.tool,
            kind: event.event_type,
            operation: safeLabel(event.metadata.tool_name),
          },
          event.metadata,
        ),
      );
      if (events.length > capacity) events.shift();
    },
  };
}

export function incidentBatch(report: LiveReport, instance: string, sessions: string) {
  const keys = sessions.split(",");
  if (keys.length > incidentPolicy.batchSize) return;
  const hash = createHash("sha256").update(instance);
  for (const key of keys) {
    const id = Number(key);
    if (!/^[1-9]\d*$/.test(key) || !report.replay[id]) return;
    const ids = report.eventIds.get(id);
    if (!ids) return;
    hash.update(
      JSON.stringify([
        key,
        ids,
        ids.filter((eid) => report.runStarts.has(eid)),
        report.replay[id].map((step) => step[1]),
      ]),
    );
  }
  return { tag: `"${hash.digest("hex")}"`, read: () => incidentEvidence(report, keys) };
}

// Reuse the published tapes and look up private metadata only on demand.
function incidentEvidence(report: LiveReport, keys: string[]) {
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
          events.push(
            evidence(
              {
                seq: index + 1,
                runStart: (events.length > 0 && report.runStarts.has(ids[index])) || undefined,
                id,
                agent,
                project: project ?? "",
                at: Date.parse(ts),
                kind,
                operation,
              },
              JSON.parse(record.metadata),
            ),
          );
        }
        return events;
      }),
    )();
  } finally {
    db.close();
  }
}
