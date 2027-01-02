import { Database } from "bun:sqlite";

import { resolvePaths, type AgentSmithPaths } from "./paths";
import { type SessionSummary, sessionCounters } from "./session";
import { reportSql } from "./report-sql";
import { rollupEvents } from "./rollup";
import { createTerminalTheme, type TerminalTheme } from "./terminal-theme";

export type { SessionSummary };

export interface ReportFilters {
  tool?: string;
  project?: string;
  limit?: number;
  sessions?: number;
}

export interface ToolSummary {
  tool: string;
  events: number;
  sessions: number;
}

export interface EventTypeSummary {
  eventType: string;
  count: number;
  sessions: number;
}

export interface ProjectSummary {
  project: string;
  events: number;
  sessions: number;
}

export interface FailureSummary {
  ts: string;
  tool: string;
  sessionId: string;
  eventType: string;
  project: string | null;
  snippet: string | null;
}

export interface SignalSummary {
  sessions: number;
  events: number;
}

export interface HealthSummary {
  activeSessions: number;
  attentionSessions: number;
  failures: SignalSummary;
  permissionDenials: SignalSummary;
  clarifications: SignalSummary;
  testFailureLoops: SignalSummary;
  contextCompressions: SignalSummary;
}

export interface StopReasonSummary {
  stopReason: string;
  sessions: number;
}

export interface FailureHotspot {
  snippet: string;
  count: number;
  sessions: number;
}

export interface AgentSmithReport {
  metricsDir: string;
  totalEvents: number;
  totalSessions: number;
  health: HealthSummary;
  activeSessions: SessionSummary[];
  attentionSessions: SessionSummary[];
  recentSessions: SessionSummary[];
  stopReasons: StopReasonSummary[];
  failureHotspots: FailureHotspot[];
  tools: ToolSummary[];
  eventTypes: EventTypeSummary[];
  projects: ProjectSummary[];
  recentFailures: FailureSummary[];
}

function compactTimestamp(timestamp: string | null): string {
  if (!timestamp) {
    return "-";
  }

  return timestamp.replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return "-";
  }

  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) {
    return remainder === 0 ? `${minutes}m` : `${minutes}m${remainder}s`;
  }

  const hours = Math.floor(minutes / 60);
  const minuteRemainder = minutes % 60;
  return minuteRemainder === 0 ? `${hours}h` : `${hours}h${minuteRemainder}m`;
}

function truncateSnippet(snippet: string | null, limit = 72): string | null {
  if (!snippet) {
    return null;
  }

  return snippet.length <= limit ? snippet : `${snippet.slice(0, limit - 1)}…`;
}

function statusTone(status: SessionSummary["status"]): "success" | "warning" | "info" {
  switch (status) {
    case "active":
      return "success";
    case "active-attention":
    case "attention":
      return "warning";
    case "completed":
      return "info";
  }
}

function renderSessionSummary(session: SessionSummary, theme: TerminalTheme = createTerminalTheme()): string {
  const parts = [
    theme.tone(session.status.padEnd(16), statusTone(session.status)),
    theme.accent(session.tool.padEnd(8)),
    (session.project ?? "-").padEnd(18),
    theme.muted(session.sessionId.slice(0, 8)),
  ];

  if (session.endedAt) {
    parts.push(`${theme.dim("ended=")}${compactTimestamp(session.endedAt)}`);
  } else if (session.startedAt) {
    parts.push(`${theme.dim("started=")}${compactTimestamp(session.startedAt)}`);
  }

  if (session.stopReason) {
    parts.push(`${theme.dim("reason=")}${session.stopReason}`);
  }

  if (session.durationSeconds !== null) {
    parts.push(`${theme.dim("duration=")}${formatDuration(session.durationSeconds)}`);
  }

  parts.push(`${theme.dim("events=")}${session.eventCount}`);

  for (const { count, label, tone } of sessionCounters) {
    if (session[count] > 0) parts.push(theme.tone(`${label}=${session[count]}`, tone));
  }

  const snippet = truncateSnippet(session.lastSnippet);
  if (snippet) {
    parts.push(`${theme.dim("last=")}${snippet}`);
  }

  return `  ${parts.join(" ")}`;
}

export function withReport<T>(
  paths: AgentSmithPaths,
  filters: ReportFilters,
  read: (report: AgentSmithReport, db: Database) => T,
): T {
  rollupEvents(paths);
  const db = new Database(paths.dbFile, { readonly: true });
  try {
    db.exec(reportSql.report_filters);
    db.query("INSERT INTO filters VALUES (?,?,?)").run(
      filters.tool ?? "",
      filters.project ?? "",
      filters.sessions ?? -1,
    );
    db.exec(reportSql.report_scope);
    db.exec(filters.project ? reportSql.report_project_roll : reportSql.report_roll);
    db.exec(reportSql.report_classified);

    const limit = filters.limit ?? 5;
    const summary = db
      .query<{ totalEvents: number; totalSessions: number; health: string }, []>(reportSql.report_summary)
      .get();
    if (!summary) throw new Error("Missing report summary");
    const sessions = (clause: string) =>
      db.query<SessionSummary, [number]>(`${reportSql.report_sessions} ${clause} LIMIT ?`).all(limit);
    const report: AgentSmithReport = {
      metricsDir: paths.metricsDir,
      totalEvents: summary.totalEvents,
      totalSessions: summary.totalSessions,
      health: JSON.parse(summary.health),
      activeSessions: sessions(reportSql.report_active),
      attentionSessions: sessions(reportSql.report_attention),
      recentSessions: sessions(reportSql.report_recent),
      stopReasons: db.query<StopReasonSummary, [number]>(reportSql.report_stops).all(limit),
      failureHotspots: db.query<FailureHotspot, [number]>(reportSql.report_hotspots).all(limit),
      tools: db.query<ToolSummary, []>(reportSql.report_tools).all(),
      eventTypes: db.query<EventTypeSummary, [number]>(reportSql.report_types).all(limit),
      projects: db.query<ProjectSummary, [number]>(reportSql.report_projects).all(limit),
      recentFailures: db.query<FailureSummary, [number]>(reportSql.report_failures).all(limit),
    };
    return read(report, db);
  } finally {
    db.close();
  }
}

export function generateReport(paths = resolvePaths(), filters: ReportFilters = {}): AgentSmithReport {
  return withReport(paths, filters, (report) => report);
}

export function renderTextReport(report: AgentSmithReport, theme: TerminalTheme = createTerminalTheme()): string {
  const lines: string[] = [];
  lines.push(theme.bold(theme.accent("Agent Smith Report")));
  lines.push(`${theme.dim("Metrics dir:")} ${report.metricsDir}`);
  lines.push(`${theme.dim("Events:")} ${report.totalEvents}`);
  lines.push(`${theme.dim("Sessions:")} ${report.totalSessions}`);
  lines.push(`${theme.dim("Active sessions:")} ${theme.success(String(report.health.activeSessions))}`);
  lines.push(
    `${theme.dim("Sessions needing attention:")} ${
      report.health.attentionSessions > 0
        ? theme.warning(String(report.health.attentionSessions))
        : String(report.health.attentionSessions)
    }`,
  );

  lines.push("");
  lines.push(theme.bold(theme.info("Health")));
  lines.push(
    `  ${theme.danger("failures:")} ${report.health.failures.sessions} sessions / ${report.health.failures.events} events`,
  );
  lines.push(
    `  ${theme.warning("permission denials:")} ${report.health.permissionDenials.sessions} sessions / ${report.health.permissionDenials.events} events`,
  );
  lines.push(
    `  ${theme.info("clarifying questions:")} ${report.health.clarifications.sessions} sessions / ${report.health.clarifications.events} events`,
  );
  lines.push(
    `  ${theme.warning("test failure loops:")} ${report.health.testFailureLoops.sessions} sessions / ${report.health.testFailureLoops.events} events`,
  );
  lines.push(
    `  ${theme.warning("context compressions:")} ${report.health.contextCompressions.sessions} sessions / ${report.health.contextCompressions.events} events`,
  );

  if (report.activeSessions.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.success("Active sessions")));
    for (const row of report.activeSessions) {
      lines.push(renderSessionSummary(row, theme));
    }
  }

  if (report.attentionSessions.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.warning("Needs attention")));
    for (const row of report.attentionSessions) {
      lines.push(renderSessionSummary(row, theme));
    }
  }

  if (report.recentSessions.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.info("Recent sessions")));
    for (const row of report.recentSessions) {
      lines.push(renderSessionSummary(row, theme));
    }
  }

  if (report.stopReasons.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.info("Stop reasons")));
    for (const row of report.stopReasons) {
      lines.push(`  ${theme.dim(`${row.stopReason}:`)} ${row.sessions} sessions`);
    }
  }

  if (report.failureHotspots.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.danger("Failure hotspots")));
    for (const row of report.failureHotspots) {
      lines.push(`  ${theme.danger(`${row.snippet}:`)} ${row.count} failures / ${row.sessions} sessions`);
    }
  }

  if (report.tools.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.accent("By tool")));
    for (const row of report.tools) {
      lines.push(`  ${theme.accent(`${row.tool}:`)} ${row.events} events / ${row.sessions} sessions`);
    }
  }

  if (report.eventTypes.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.info("Top event types")));
    for (const row of report.eventTypes) {
      lines.push(`  ${theme.info(`${row.eventType}:`)} ${row.count} events / ${row.sessions} sessions`);
    }
  }

  if (report.projects.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.accent("Projects")));
    for (const row of report.projects) {
      lines.push(`  ${theme.accent(`${row.project}:`)} ${row.events} events / ${row.sessions} sessions`);
    }
  }

  if (report.recentFailures.length > 0) {
    lines.push("");
    lines.push(theme.bold(theme.danger("Recent failures")));
    for (const row of report.recentFailures) {
      const suffix = row.snippet ? ` - ${row.snippet}` : "";
      const project = row.project ? ` ${row.project}` : "";
      lines.push(
        `  ${theme.muted(row.ts)} ${theme.accent(row.tool)}${project} ${theme.danger(row.eventType)}${suffix}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
