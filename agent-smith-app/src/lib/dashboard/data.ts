import { Database } from "bun:sqlite";
import { capabilitiesFor, isMetric, signalByEvent } from "./coverage";
import { projectFromPath } from "../events";
import { resolvePaths } from "../paths";
import { buildWhere } from "../report";
import { sessionKey } from "../store";
import { rollupEvents } from "../rollup";
import { type Activity, type Entry, type Fix, type Issue, type Scope, type Snapshot, summarize } from "./model";

type Channels = { ids: Map<string, number>; sessions: Map<number, number> };

interface EventRow extends Entry {
  session_id: string;
  id: number;
  kind: string;
  operation: string | null;
  invocation: string | null;
  detail: string | null;
}

const categories = new Map([
  ["tool_failure", "Tool failure"],
  ["command_failure", "Command failure"],
  ["session_error", "Session error"],
  ["stop_failure", "Stop failure"],
  ["test_failure_loop", "Test loop"],
  ["permission_denied", "Permission denied"],
  ["permission_auto_denied", "Auto-denial"],
]);

function attempts(db: Database, scope: Scope, details: boolean): Fix[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_attempts'").get()) return [];
  // Older databases remain readable without opening them for writing.
  const signals = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recommendation_signals'").get();
  const rows = db
    .query(`
    SELECT ${signals ? "signal, project" : "NULL AS signal, NULL AS project"}, tool, repo_root AS root, recorded_at AS at, state, title,
      CASE WHEN json_valid(changed_files_json) THEN json_array_length(changed_files_json) ELSE 0 END AS files,
      CASE WHEN ? THEN COALESCE(evaluation_summary,apply_summary) END AS summary
    FROM recommendation_attempts ${signals ? "LEFT JOIN recommendation_signals ON attempt_id = id" : ""}
    ORDER BY recorded_at DESC, id DESC
  `)
    .all(Number(details)) as (Fix & { root: string; summary: string | null })[];
  return rows.flatMap(({ root, summary, project: selected, ...fix }) => {
    const project = projectFromPath(selected ?? root);
    if ((scope.tool && fix.tool !== scope.tool) || (scope.project && scope.project !== project)) return [];
    return [{ ...fix, project, detail: summary?.slice(0, 320) }];
  });
}

function readSnapshot(
  db: Database,
  scope: Scope,
  details: boolean,
  includeReplay: boolean,
  channels?: Channels,
): Snapshot {
  const { where, params } = buildWhere(scope, "e.");
  const rows = db
    .query(`
    SELECT s.id, s.session_id, e.tool, e.project, e.ts AS at, e.event_type AS kind,
      CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata,'$.tool_name') END AS operation,
      CASE WHEN json_valid(e.metadata) THEN json_extract(e.metadata,'$.tool_use_id') END AS invocation,
      CASE WHEN ? AND json_valid(e.metadata) THEN COALESCE(json_extract(e.metadata,'$.error'),
        json_extract(e.metadata,'$.stderr_snippet'),e.snippet) END AS detail
    FROM events e JOIN sessions s ON s.tool=e.tool AND s.session_id=e.session_id
    ${where} ORDER BY e.ts, e.id
  `)
    .iterate(Number(details), ...params) as Iterable<EventRow>;
  const first = new Map<number, Activity>();
  const activity = new Map<string, Activity>();
  const issues: Issue[] = [];
  const failures = new Set<string>();
  const replay: Snapshot["replay"] = includeReplay ? {} : undefined;
  const safeLabel = (value: string) => (/^[\w.-]{1,64}$/.test(value) ? value : "");
  for (const row of rows) {
    const { tool, project, at, kind } = row;
    if (kind === "demo_note" || kind === "analysis_run") continue;
    const id = first.get(row.id)?.id ?? first.size + 1;
    const key = JSON.stringify([id, project, at.slice(0, 10)]);
    let item = activity.get(key);
    if (!item) {
      item = {
        tool,
        project,
        at,
        firstAt: at,
        signals: [],
        recorded: {},
        id,
        events: 0,
        calls: 0,
        issues: 0,
        subagents: 0,
        clarifications: 0,
        compressions: 0,
        tools: Object.create(null),
      };
      activity.set(key, item);
      if (!first.has(row.id)) {
        first.set(row.id, item);
        const channel = channels?.ids.get(sessionKey(row));
        if (channel) channels?.sessions.set(channel, id);
      }
    }
    item.at = at;
    item.events++;
    // Keep raw event counts separate from the deduplicated issue log.
    if (kind !== "usage" && isMetric(kind)) {
      item.recorded[kind] = (item.recorded[kind] ?? 0) + 1;
      const signal = signalByEvent[kind];
      if (signal && !item.signals.includes(signal)) item.signals.push(signal);
    }
    const operation = typeof row.operation === "string" ? row.operation.trim().slice(0, 80) : "";
    if (kind === "tool_attempt") {
      item.calls++;
      const label = operation || "Unknown tool";
      item.tools[label] = (item.tools[label] ?? 0) + 1;
    }
    if (kind === "subagent_start") item.subagents++;
    if (kind === "context_compression") item.compressions++;
    if (kind === "clarifying_question") item.clarifications++;
    const category = categories.get(kind);
    // A failed shell call can produce both command_failure and tool_failure.
    if (row.invocation && (kind === "tool_failure" || kind === "command_failure")) {
      const failure = JSON.stringify([id, project, row.invocation]);
      if (failures.has(failure)) continue;
      failures.add(failure);
    }
    if (replay) {
      replay[id] ??= [];
      replay[id].push([at, project, safeLabel(kind) || "event", safeLabel(operation)]);
    }
    if (!category) continue;
    item.issues++;
    issues.push({
      tool,
      project,
      id,
      at,
      kind: category,
      operation: operation || category,
      detail: typeof row.detail === "string" ? row.detail.slice(0, 320) : undefined,
    });
  }
  // Costs are session totals. Only count single-project sessions and attach the total
  // to their first activity day so shorter windows omit partial sessions.
  const usage = db
    .query(`
    SELECT s.id, COALESCE(s.input_tokens,0) AS input, COALESCE(s.output_tokens,0) AS output,
           COALESCE(s.estimated_cost_usd,0) AS cost
    FROM sessions s
    WHERE (s.assistant_turns > 0 OR s.input_tokens > 0 OR s.output_tokens > 0 OR s.estimated_cost_usd > 0)
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.tool=s.tool AND e.session_id=s.session_id
                      AND e.project IS NOT s.project)
  `)
    .iterate() as Iterable<{ id: number } & NonNullable<Activity["usage"]>>;
  for (const { id, ...totals } of usage) {
    const item = first.get(id);
    if (item) item.usage = totals;
  }
  const fixes = attempts(db, scope, details);
  const rowsByDay = [...activity.values()];
  const hosts = (rows: Entry[], fixes: Entry[]) =>
    capabilitiesFor([...new Set([...rows, ...fixes].map((row) => row.tool))].sort());
  const snapshot: Snapshot = {
    scope,
    generatedAt: new Date().toISOString(),
    replay,
    activity: rowsByDay,
    issues: issues.reverse(),
    fixes,
    capabilities: hosts(rowsByDay, fixes),
  };
  // CLI restrictions remove excluded data from the exported file, including its embedded JSON.
  if (!scope.days) return snapshot;
  const window = summarize(snapshot, scope);
  if (replay) {
    for (const id of Object.keys(replay).map(Number)) {
      replay[id] = replay[id].filter(([at]) => at >= window.from);
      if (!replay[id].length) delete replay[id];
    }
  }
  return {
    ...snapshot,
    capabilities: hosts(window.activity, window.fixes),
    activity: window.activity,
    issues: window.issues,
    fixes: snapshot.fixes.filter((fix) => fix.at >= window.from),
  };
}

export function collectDashboard(
  paths = resolvePaths(),
  scope: Scope = {},
  details = false,
  includeReplay = true,
  channels?: Channels,
): Snapshot {
  rollupEvents(paths);
  const db = new Database(paths.dbFile, { readonly: true });
  try {
    return db.transaction(() => readSnapshot(db, scope, details, includeReplay, channels))();
  } finally {
    db.close();
  }
}
