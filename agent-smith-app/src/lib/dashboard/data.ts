import { Database } from "bun:sqlite";
import { capabilitiesFor, isMetric, issueCategories } from "./coverage";
import { incidentKinds } from "./incidents";
import { projectFromPath } from "../events";
import { type AgentSmithPaths, resolvePaths } from "../paths";
import { signalByEvent } from "../signals";
import { sessionKey } from "../store";
import { rollupEvents } from "../rollup";
import {
  type Activity,
  type DashboardFormat,
  type Entry,
  type Fix,
  type Issue,
  type Scope,
  type Snapshot,
  selectWindow,
} from "./model";

type ChannelLookup = (key: string) => number | undefined;
type Projection = { format: DashboardFormat } | { format: "live"; channelFor: ChannelLookup };

export function safeLabel(value: unknown) {
  return typeof value === "string" && /^[\w.-]{1,64}$/.test(value) ? value : "";
}

interface EventRow extends Entry {
  eid: number;
  session_id: string;
  id: number;
  kind: string;
  operation: string | null;
  invocation: string | null;
  detail: string | null;
}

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

export function readSnapshot(db: Database, scope: Scope, details: boolean, projection: Projection) {
  const params = [scope.tool, scope.project].filter((value): value is string => !!value);
  const boundaries =
    projection.format === "live" ? "OR e.event_type IN ('session_start','session_stop','session_end')" : "";
  const rows = db
    .query(`
    SELECT e.id AS eid, s.id, ${projection.format === "live" ? "s.session_id" : "''"} AS session_id, e.tool, e.project, e.ts AS at, e.event_type AS kind,
      e.operation, e.call_id AS invocation,
      CASE WHEN ? THEN (SELECT COALESCE(json_extract(metadata,'$.error'),
        json_extract(metadata,'$.stderr_snippet'),snippet) FROM events WHERE id=e.id AND json_valid(metadata)) END AS detail
    FROM event_fields e JOIN sessions s ON s.tool=e.tool AND s.session_id=e.session_id
    WHERE e.event_type NOT IN ('demo_note','analysis_run')
      ${scope.tool ? "AND e.tool=?" : ""} ${scope.project ? `AND (e.project=? ${boundaries})` : ""}
    ORDER BY e.ts, e.id
  `)
    .iterate(Number(details), ...params) as Iterable<EventRow>;
  const first = new Map<number, Activity>();
  const activity = new Map<string, Activity>();
  const issues: Issue[] = [];
  const failures = new Set<string>();
  const sessions = new Map<number, number>();
  const lastCalls = new Map<string, string>();
  const replay: NonNullable<Snapshot["replay"]> = {};
  const eventIds = new Map<number, number[]>();
  const pendingBoundary = new Set<number>();
  const runStarts = new Set<number>();
  const record = projection.format === "html" || projection.format === "live";
  for (const row of rows) {
    const { tool, project, at, kind } = row;
    // Only lifecycle rows may cross the SQL project filter. Save the break,
    // without allocating a public session or a replay step for the hidden row.
    if (scope.project && project !== scope.project) {
      if (first.has(row.id)) pendingBoundary.add(row.id);
      continue;
    }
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
        if (projection.format === "live") {
          const channel = projection.channelFor(sessionKey(row));
          if (channel) sessions.set(channel, id);
        }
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
      if (projection.format === "live") lastCalls.set(tool, at);
      const label = operation || "Unknown tool";
      item.tools[label] = (item.tools[label] ?? 0) + 1;
    }
    if (kind === "subagent_start") item.subagents++;
    if (kind === "context_compression") item.compressions++;
    if (kind === "clarifying_question") item.clarifications++;
    const category = issueCategories.get(kind);
    // A failed shell call can produce both command_failure and tool_failure.
    if (row.invocation && (kind === "tool_failure" || kind === "command_failure")) {
      const failure = JSON.stringify([id, project, row.invocation]);
      if (failures.has(failure)) continue;
      failures.add(failure);
    }
    if (record) {
      if (projection.format === "live") {
        if (incidentKinds.has(kind) && pendingBoundary.delete(row.id)) runStarts.add(row.eid);
        if (!eventIds.has(id)) eventIds.set(id, []);
        eventIds.get(id)?.push(row.eid);
      }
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
      AND NOT EXISTS (SELECT 1 FROM event_fields e WHERE e.tool=s.tool AND e.session_id=s.session_id
                      AND e.project IS NOT s.project)
  `)
    .iterate() as Iterable<{ id: number } & NonNullable<Activity["usage"]>>;
  for (const { id, ...totals } of usage) {
    const item = first.get(id);
    if (item) item.usage = totals;
  }
  const fixes = attempts(db, scope, details);
  const collected = { scope, activity: [...activity.values()], issues: issues.reverse(), fixes };
  // Prune the export, including replay, before exposing any host capabilities.
  const window = scope.days ? selectWindow(collected, scope) : collected;
  const tools = new Set([...window.activity, ...window.fixes].map((row) => row.tool));
  const snapshot: Snapshot = {
    scope,
    generatedAt: new Date().toISOString(),
    activity: window.activity,
    issues: window.issues,
    fixes: window.fixes,
    capabilities: capabilitiesFor([...tools].sort()),
  };
  if ("from" in window) {
    for (const [tool, at] of lastCalls) if (at < window.from) lastCalls.delete(tool);
    for (const id of Object.keys(replay).map(Number)) {
      replay[id] = replay[id].filter(([at]) => at >= window.from);
      const keys = eventIds.get(id);
      if (keys) keys.splice(0, keys.length - replay[id].length);
      if (!replay[id].length) delete replay[id];
    }
  }
  return { snapshot, replay, sessions, lastCalls, eventIds, runStarts };
}

function collectReport(paths: AgentSmithPaths, scope: Scope, details: boolean, projection: Projection) {
  rollupEvents(paths);
  const db = new Database(paths.dbFile, { readonly: true });
  try {
    return db.transaction(() => readSnapshot(db, scope, details, projection))();
  } finally {
    db.close();
  }
}

export function collectDashboard(
  paths = resolvePaths(),
  scope: Scope = {},
  details = false,
  format: DashboardFormat = "html",
): Snapshot {
  const { snapshot, replay } = collectReport(paths, scope, details, { format });
  if (format === "html") snapshot.replay = replay;
  return snapshot;
}

export function collectLiveDashboard(scope: Scope, details: boolean, channelFor: ChannelLookup) {
  return collectReport(resolvePaths(), scope, details, { format: "live", channelFor });
}
