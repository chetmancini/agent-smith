/// <reference lib="es2024.collection" />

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
  title: string;
  state: string;
  files: number;
  detail?: string;
}

export interface Snapshot {
  generatedAt: string;
  scope: Scope;
  activity: Activity[];
  issues: Issue[];
  fixes: Fix[];
}

export type Summary = ReturnType<typeof summarize>;

// Also embedded in the offline report. Keep calculations independent of the DOM and Bun.
export function summarize(source: Snapshot, scope: Scope = {}) {
  const day = 86400000;
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  // Hold the time window fixed when changing agents or projects in a saved report.
  const days = scope.days || source.scope.days;
  const latest = (entries: Entry[]) => entries.reduce((last, row) => (row.at > last ? row.at : last), "").slice(0, 10);
  const anchor = days ? latest([...source.activity, ...source.fixes]) : "";
  const start = days && anchor ? date(Date.parse(anchor) - (days - 1) * day) : "";
  const matches = (row: Entry) =>
    row.at >= start && (!scope.tool || row.tool === scope.tool) && (!scope.project || row.project === scope.project);
  const activity = source.activity.filter(matches);
  const fixes = source.fixes.filter(matches);
  const issues = source.issues.filter(matches);
  const records = [...activity, ...fixes];
  const end = records.length ? anchor || latest(records) : "";
  const first = records.reduce((earliest, row) => (row.at < earliest ? row.at : earliest), end);
  const from = end ? start || first.slice(0, 10) : "";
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
  function breakdown<K>(key: (row: Activity) => K) {
    return [...Map.groupBy(activity, key)]
      .map(([name, group]) => ({
        name,
        ...counts(group),
        events: group.reduce((sum, row) => sum + row.events, 0),
        tool: group[0].tool,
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
