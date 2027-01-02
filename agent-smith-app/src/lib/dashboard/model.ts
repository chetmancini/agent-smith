/// <reference lib="es2024.collection" />

import type { MetricKey, capabilitiesFor } from "./coverage";
import type { Signal } from "../signals";

export type DashboardFormat = "text" | "json" | "html";

export interface Scope {
  tool?: string;
  project?: string;
  days?: number;
}

export interface Entry {
  tool: string;
  project: string | null;
  at: string;
}

// Each row covers one UTC day in one project. The id is local to this snapshot.
export interface Activity extends Entry {
  firstAt: string;
  clipped?: true;
  signals: Signal[];
  recorded: Partial<Record<MetricKey, number>>;
  usage?: { input: number; output: number; cost: number };
  id: number;
  events: number;
  calls: number;
  issues: number;
  subagents: number;
  clarifications: number;
  compressions: number;
  tools: Record<string, number>;
}

export interface Issue extends Entry {
  id: number;
  kind: string;
  operation: string;
  detail?: string;
}

export interface Fix extends Entry {
  signal: Signal | null;
  title: string;
  state: string;
  files: number;
  detail?: string;
}

// Ordered by event time and ingestion order. No host session IDs or payloads.
export type ReplayStep = [at: string, project: string | null, kind: string, operation: string];

export interface Snapshot {
  replay?: Record<number, ReplayStep[]>;
  capabilities: ReturnType<typeof capabilitiesFor>;
  generatedAt: string;
  scope: Scope;
  activity: Activity[];
  issues: Issue[];
  fixes: Fix[];
}

export type Summary = ReturnType<typeof summarize>;

// Also embedded in the offline report. Keep calculations independent of the DOM and Bun.
export function selectWindow(source: Pick<Snapshot, "activity" | "fixes" | "issues" | "scope">, scope: Scope = {}) {
  // Hold the time window fixed when changing agents or projects in a saved report.
  const days = scope.days || source.scope.days;
  const latest = (entries: Entry[]) => entries.reduce((last, row) => (row.at > last ? row.at : last), "").slice(0, 10);
  const anchor = days ? latest([...source.activity, ...source.fixes]) : "";
  const start = days && anchor ? new Date(Date.parse(anchor) - (days - 1) * 86400000).toISOString().slice(0, 10) : "";
  const matches = (row: Entry) =>
    row.at >= start && (!scope.tool || row.tool === scope.tool) && (!scope.project || row.project === scope.project);
  // Preserve eligibility across CLI pruning and narrower browser filters without
  // exporting the hidden dates, signals or activity of a partial session.
  const sessionKey = (row: Activity) => JSON.stringify([row.tool, row.project, row.id]);
  const clipped = new Set<string>();
  for (const row of source.activity) {
    if (row.clipped || row.at < start) clipped.add(sessionKey(row));
  }
  const activity = source.activity
    .filter(matches)
    .map((row): Activity => (clipped.size && clipped.has(sessionKey(row)) ? { ...row, clipped: true } : row));
  const fixes = source.fixes.filter(matches);
  const issues = source.issues.filter(matches);
  const records = [...activity, ...fixes];
  const end = records.length ? anchor || latest(records) : "";
  const first = records.reduce((earliest, row) => (row.at < earliest ? row.at : earliest), end);
  const from = end ? start || first.slice(0, 10) : "";
  return { activity, issues, fixes, from, end };
}

export const measurementPolicy = {
  windowDays: 14,
  minSessions: 5,
  labels: {
    failures: "Failures",
    permissionDenials: "Permission denials",
    clarifications: "Clarifications",
    contextCompression: "Context compression",
    testFailureLoops: "Test failure loops",
  } satisfies Record<Signal, string>,
};

export function summarize(source: Snapshot, scope: Scope = {}) {
  return summarizeWindow(selectWindow(source, scope), source.capabilities, measurementPolicy);
}

export function summarizeWindow(
  { activity, issues, fixes: visibleFixes, from, end }: ReturnType<typeof selectWindow>,
  capabilities: Snapshot["capabilities"],
  { labels, windowDays, minSessions }: typeof measurementPolicy,
) {
  const day = 86400000;
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const totals = new Map<string, Activity["recorded"]>();
  for (const row of activity) {
    const counts = totals.get(row.tool) ?? {};
    for (const key of Object.keys(row.recorded) as MetricKey[]) {
      counts[key] = (counts[key] ?? 0) + (row.recorded[key] ?? 0);
    }
    if (row.usage) counts.usage = (counts.usage ?? 0) + 1;
    totals.set(row.tool, counts);
  }
  const visible = new Set([...totals.keys(), ...visibleFixes.map((f) => f.tool)]);
  const coverage = capabilities.map(({ key, label, signal, hosts }) => {
    const cells = hosts
      .filter((h) => visible.has(h.tool))
      .map((host) => {
        const supported = host.support === "supported" || host.support === "limited";
        const counts = totals.get(host.tool);
        const count = counts?.[key] ?? (supported && counts ? 0 : null);
        return { ...host, count };
      });
    const counts = cells.flatMap((cell) => (cell.count === null ? [] : [cell.count]));
    return { key, label, signal, hosts: cells, total: counts.length ? counts.reduce((a, b) => a + b, 0) : null };
  });
  const callCoverage = coverage.find((row) => row.key === "tool_attempt");
  // Count each host/project session once, even across midnight or repeated failures.
  const groupKey = (row: Entry) => JSON.stringify([row.tool, row.project]);
  const cohorts = new Map<string, Map<number, { start: number; end: number; signals: Set<Signal> }>>();
  for (const row of visibleFixes.length ? activity : []) {
    if (row.clipped) continue;
    const key = groupKey(row);
    let group = cohorts.get(key);
    if (!group) {
      group = new Map();
      cohorts.set(key, group);
    }
    const session = group.get(row.id) ?? { start: Infinity, end: -Infinity, signals: new Set<Signal>() };
    session.start = Math.min(session.start, Date.parse(row.firstAt));
    session.end = Math.max(session.end, Date.parse(row.at));
    for (const signal of row.signals) session.signals.add(signal);
    group.set(row.id, session);
  }
  function measure(fix: Fix) {
    if (!fix.signal || !fix.project || !fix.files) return null;
    // A missing event from an unsupported integration cannot establish a zero rate.
    const supports = coverage
      .filter((row) => row.signal === fix.signal)
      .map((row) => row.hosts.find((host) => host.tool === fix.tool)?.support);
    const available = supports.some((value) => value === "supported" || value === "limited");
    const at = Date.parse(fix.at);
    const before = { affected: 0, sessions: 0 };
    const after = { affected: 0, sessions: 0 };
    for (const session of cohorts.get(groupKey(fix))?.values() ?? []) {
      // Omit sessions spanning the change or either edge of the measurement window.
      if (session.start < at - windowDays * day || session.end >= at + windowDays * day) continue;
      const side = session.end < at ? before : session.start >= at ? after : null;
      if (!side) continue;
      side.sessions++;
      if (session.signals.has(fix.signal)) side.affected++;
    }
    const sample = (side: typeof before) => ({
      ...side,
      rate: available && side.sessions ? side.affected / side.sessions : null,
    });
    const delta = after.affected * before.sessions - before.affected * after.sessions;
    const status = !available
      ? supports.includes("unknown")
        ? "unknown"
        : "unavailable"
      : Math.min(before.sessions, after.sessions) < minSessions
        ? "insufficient_data"
        : delta < 0
          ? "lower"
          : delta > 0
            ? "higher"
            : "unchanged";
    return { label: labels[fix.signal], status, windowDays, minSessions, before: sample(before), after: sample(after) };
  }
  const fixes = visibleFixes.map((fix) => ({ ...fix, measurement: measure(fix) }));
  const span = end ? 1 + Math.round((Date.parse(end) - Date.parse(from)) / day) : 0;
  const step = span <= 62 ? 1 : span <= 365 ? 7 : Math.ceil(span / 52);
  const bucket = (row: Entry) => Math.floor((Date.parse(row.at.slice(0, 10)) - Date.parse(from)) / (step * day));
  const periods = Map.groupBy(activity, bucket);
  const resolved = fixes.filter((row) => row.state === "resolved");
  const resolutions = Map.groupBy(resolved, bucket);
  const buckets = Array.from({ length: Math.ceil(span / step) }, (_, i) => ({
    at: date(Date.parse(from) + i * step * day),
    until: date(Date.parse(from) + Math.min(span - 1, (i + 1) * step - 1) * day),
    ...counts(periods.get(i) ?? []),
    resolved: resolutions.get(i)?.length ?? 0,
  }));
  const tools = new Map<string, number>();
  const usage = { sessions: 0, input: 0, output: 0, cost: 0 };
  for (const row of activity) {
    if (row.usage) {
      usage.sessions++;
      usage.input += row.usage.input;
      usage.output += row.usage.output;
      usage.cost += row.usage.cost;
    }
    for (const [key, count] of Object.entries(row.tools)) tools.set(key, (tools.get(key) ?? 0) + count);
  }
  function counts(group: Activity[]) {
    return {
      sessions: new Set(group.map((row) => row.id)).size,
      affected: new Set(group.filter((row) => row.issues).map((row) => row.id)).size,
      calls: group.reduce((sum, row) => sum + row.calls, 0),
      issues: group.reduce((sum, row) => sum + row.issues, 0),
    };
  }
  const callHosts = new Set(
    callCoverage?.hosts.filter((h) => h.support === "supported" || h.support === "limited").map((h) => h.tool),
  );
  function breakdown<K>(key: (row: Activity) => K) {
    return [...Map.groupBy(activity, key)]
      .map(([name, group]) => ({
        name,
        ...counts(group),
        events: group.reduce((sum, row) => sum + row.events, 0),
        tool: group[0].tool,
        callsAvailable: group.some((row) => row.calls || callHosts.has(row.tool)),
        projects: [...new Set(group.map((row) => row.project))],
        at: group.reduce((last, row) => (row.at > last ? row.at : last), ""),
      }))
      .sort((a, b) => b.sessions - a.sessions || b.calls - a.calls);
  }
  const sessions = breakdown((row) => row.id).sort((a, b) => b.at.localeCompare(a.at));
  function ranks(key: "kind" | "operation") {
    return [...Map.groupBy(issues, (row) => row[key])]
      .map(([label, group]): [string, number] => [label, group.length])
      .sort((a, b) => b[1] - a[1]);
  }
  const projects = breakdown((row) => row.project);
  const mostAffected = projects
    .filter((row) => row.affected && row.name)
    .sort((a, b) => b.affected - a.affected || b.issues - a.issues)[0];
  return {
    from,
    end,
    step,
    buckets,
    usage,
    coverage,
    callsAvailable: callCoverage?.total != null,
    callHosts: [...callHosts].filter((tool) => totals.has(tool)),
    events: activity.reduce((sum, row) => sum + row.events, 0),
    calls: activity.reduce((sum, row) => sum + row.calls, 0),
    subagents: activity.reduce((sum, row) => sum + row.subagents, 0),
    clarifications: activity.reduce((sum, row) => sum + row.clarifications, 0),
    compressions: activity.reduce((sum, row) => sum + row.compressions, 0),
    resolved: resolved.length,
    affected: sessions.filter((row) => row.issues).length,
    sessions,
    issues,
    fixes,
    activity,
    agents: breakdown((row) => row.tool),
    projects,
    mostAffected,
    kinds: ranks("kind"),
    hotspots: ranks("operation"),
    tools: [...tools].sort((a, b) => b[1] - a[1]),
  };
}
