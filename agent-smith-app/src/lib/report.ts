import { Database } from "bun:sqlite";

import { resolvePaths, type AgentSmithPaths } from "./paths";
import { rollupEvents } from "./rollup";
import { createTerminalTheme, type TerminalTheme } from "./terminal-theme";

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

export interface SessionSummary {
  sessionId: string;
  tool: string;
  project: string | null;
  status: "active" | "active-attention" | "attention" | "completed";
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  stopReason: string | null;
  eventCount: number;
  failureCount: number;
  denialCount: number;
  clarificationCount: number;
  testLoopCount: number;
  compressionCount: number;
  lastSnippet: string | null;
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

type SessionAggregateRow = Omit<SessionSummary, "status">;

interface SessionHealthRow {
  activeSessions: number;
  attentionSessions: number;
  failureSessions: number;
  failureEvents: number;
  denialSessions: number;
  denialEvents: number;
  clarificationSessions: number;
  clarificationEvents: number;
  testLoopSessions: number;
  testLoopEvents: number;
  compressionSessions: number;
  compressionEvents: number;
}

const failureEventTypesSql = "('tool_failure', 'command_failure', 'session_error', 'stop_failure')";

function openDatabase(paths: AgentSmithPaths): Database {
  return new Database(paths.dbFile, { readonly: true });
}

export function buildWhere(
  filters: ReportFilters,
  fieldPrefix = "",
): {
  where: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];

  if (filters.tool) {
    clauses.push(`${fieldPrefix}tool = ?`);
    params.push(filters.tool);
  }

  if (filters.project) {
    clauses.push(`${fieldPrefix}project = ?`);
    params.push(filters.project);
  }

  if (filters.sessions !== undefined) {
    const scope = buildWhere({ tool: filters.tool, project: filters.project });
    clauses.push(`(${fieldPrefix}tool, ${fieldPrefix}session_id) IN (
      SELECT tool, session_id FROM events ${scope.where}
      GROUP BY tool, session_id ORDER BY MAX(ts) DESC, MAX(id) DESC LIMIT ?
    )`);
    params.push(...scope.params, String(filters.sessions));
  }

  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

function finalWhere(where: string, extraClauses: string[] = []): string {
  const clauses = [where ? where.replace(/^WHERE /, "") : "", ...extraClauses].filter(Boolean);
  return clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
}

function classifySessionStatus(session: Omit<SessionSummary, "status">): SessionSummary["status"] {
  const attention =
    session.failureCount > 0 || session.denialCount > 0 || session.testLoopCount > 0 || session.compressionCount > 0;
  if (!session.endedAt) {
    return attention ? "active-attention" : "active";
  }
  return attention ? "attention" : "completed";
}

function buildScopedSessionAggregate(filters: ReportFilters): {
  sql: string;
  params: string[];
} {
  const { where, params } = buildWhere(filters, "e.");
  return {
    sql: `
      SELECT
        e.tool, e.session_id AS sessionId,
        MIN(e.project) AS project,
        COUNT(*) AS eventCount,
        COALESCE(SUM(CASE WHEN e.event_type IN ${failureEventTypesSql} THEN 1 ELSE 0 END), 0) AS failureCount,
        COALESCE(SUM(CASE WHEN e.event_type IN ('permission_denied', 'permission_auto_denied') THEN 1 ELSE 0 END), 0) AS denialCount,
        COALESCE(SUM(CASE WHEN e.event_type = 'clarifying_question' THEN 1 ELSE 0 END), 0) AS clarificationCount,
        COALESCE(SUM(CASE WHEN e.event_type = 'test_failure_loop' THEN 1 ELSE 0 END), 0) AS testLoopCount,
        COALESCE(SUM(CASE WHEN e.event_type = 'context_compression' THEN 1 ELSE 0 END), 0) AS compressionCount
      FROM events e
      ${where}
      GROUP BY e.tool, e.session_id
    `,
    params,
  };
}

function buildSessionEventClause(
  filters: ReportFilters,
  eventAlias: string,
  sessionAlias: string,
): {
  clause: string;
  params: string[];
} {
  const clauses = [
    `${eventAlias}.tool = ${sessionAlias}.tool`,
    `${eventAlias}.session_id = ${sessionAlias}.session_id`,
  ];
  const params: string[] = [];

  if (filters.tool) {
    clauses.push(`${eventAlias}.tool = ?`);
    params.push(filters.tool);
  }

  if (filters.project) {
    clauses.push(`${eventAlias}.project = ?`);
    params.push(filters.project);
  }

  return {
    clause: clauses.join(" AND "),
    params,
  };
}

function queryTotalSessions(db: Database, filters: ReportFilters): number {
  if (!filters.project) {
    const { where, params } = buildWhere(filters);
    return (
      (db.query(`SELECT COUNT(*) AS count FROM sessions ${where}`).get(...params) as { count: number } | null)?.count ??
      0
    );
  }

  const { where, params } = buildWhere(filters);
  return (
    (
      db.query(`SELECT COUNT(DISTINCT json_array(tool, session_id)) AS count FROM events ${where}`).get(...params) as {
        count: number;
      } | null
    )?.count ?? 0
  );
}

function queryHealth(db: Database, filters: ReportFilters): SessionHealthRow {
  const emptyHealth: SessionHealthRow = {
    activeSessions: 0,
    attentionSessions: 0,
    failureSessions: 0,
    failureEvents: 0,
    denialSessions: 0,
    denialEvents: 0,
    clarificationSessions: 0,
    clarificationEvents: 0,
    testLoopSessions: 0,
    testLoopEvents: 0,
    compressionSessions: 0,
    compressionEvents: 0,
  };

  if (!filters.project) {
    const { where, params } = buildWhere(filters);
    return (
      (db
        .query(
          `
            SELECT
              COALESCE(SUM(CASE WHEN ended_at IS NULL THEN 1 ELSE 0 END), 0) AS activeSessions,
              COALESCE(
                SUM(
                  CASE
                    WHEN failure_count > 0 OR denial_count + auto_denial_count > 0 OR test_loop_count > 0 OR compression_count > 0
                    THEN 1
                    ELSE 0
                  END
                ),
                0
              ) AS attentionSessions,
              COALESCE(SUM(CASE WHEN failure_count > 0 THEN 1 ELSE 0 END), 0) AS failureSessions,
              COALESCE(SUM(failure_count), 0) AS failureEvents,
              COALESCE(SUM(CASE WHEN denial_count + auto_denial_count > 0 THEN 1 ELSE 0 END), 0) AS denialSessions,
              COALESCE(SUM(denial_count + auto_denial_count), 0) AS denialEvents,
              COALESCE(SUM(CASE WHEN clarification_count > 0 THEN 1 ELSE 0 END), 0) AS clarificationSessions,
              COALESCE(SUM(clarification_count), 0) AS clarificationEvents,
              COALESCE(SUM(CASE WHEN test_loop_count > 0 THEN 1 ELSE 0 END), 0) AS testLoopSessions,
              COALESCE(SUM(test_loop_count), 0) AS testLoopEvents,
              COALESCE(SUM(CASE WHEN compression_count > 0 THEN 1 ELSE 0 END), 0) AS compressionSessions,
              COALESCE(SUM(compression_count), 0) AS compressionEvents
            FROM sessions
            ${where}
          `,
        )
        .get(...params) as SessionHealthRow | null) ?? emptyHealth
    );
  }

  const { sql, params } = buildScopedSessionAggregate(filters);
  return (
    (db
      .query(
        `
          WITH scoped AS (${sql})
          SELECT
            COALESCE(SUM(CASE WHEN s.ended_at IS NULL THEN 1 ELSE 0 END), 0) AS activeSessions,
            COALESCE(
              SUM(
                CASE
                  WHEN scoped.failureCount > 0
                    OR scoped.denialCount > 0
                    OR scoped.testLoopCount > 0
                    OR scoped.compressionCount > 0
                  THEN 1
                  ELSE 0
                END
              ),
              0
            ) AS attentionSessions,
            COALESCE(SUM(CASE WHEN scoped.failureCount > 0 THEN 1 ELSE 0 END), 0) AS failureSessions,
            COALESCE(SUM(scoped.failureCount), 0) AS failureEvents,
            COALESCE(SUM(CASE WHEN scoped.denialCount > 0 THEN 1 ELSE 0 END), 0) AS denialSessions,
            COALESCE(SUM(scoped.denialCount), 0) AS denialEvents,
            COALESCE(SUM(CASE WHEN scoped.clarificationCount > 0 THEN 1 ELSE 0 END), 0) AS clarificationSessions,
            COALESCE(SUM(scoped.clarificationCount), 0) AS clarificationEvents,
            COALESCE(SUM(CASE WHEN scoped.testLoopCount > 0 THEN 1 ELSE 0 END), 0) AS testLoopSessions,
            COALESCE(SUM(scoped.testLoopCount), 0) AS testLoopEvents,
            COALESCE(SUM(CASE WHEN scoped.compressionCount > 0 THEN 1 ELSE 0 END), 0) AS compressionSessions,
            COALESCE(SUM(scoped.compressionCount), 0) AS compressionEvents
          FROM scoped
          JOIN sessions s ON s.tool = scoped.tool AND s.session_id = scoped.sessionId
        `,
      )
      .get(...params) as SessionHealthRow | null) ?? emptyHealth
  );
}

function querySessionRows(
  db: Database,
  filters: ReportFilters,
  extraClauses: string[],
  orderBy: string,
  limit: number,
): SessionSummary[] {
  let rows: SessionAggregateRow[];

  if (filters.project) {
    const { sql, params } = buildScopedSessionAggregate(filters);
    const { clause: snippetClause, params: snippetParams } = buildSessionEventClause(filters, "se", "s");
    const { clause: fallbackSnippetClause, params: fallbackSnippetParams } = buildSessionEventClause(
      filters,
      "se2",
      "s",
    );

    rows = db
      .query(
        `
          WITH scoped AS (${sql})
          SELECT *
          FROM (
            SELECT
              s.session_id AS sessionId,
              s.tool,
              COALESCE(scoped.project, s.project) AS project,
              s.started_at AS startedAt,
              s.ended_at AS endedAt,
              s.duration_seconds AS durationSeconds,
              s.stop_reason AS stopReason,
              scoped.eventCount AS eventCount,
              scoped.failureCount AS failureCount,
              scoped.denialCount AS denialCount,
              scoped.clarificationCount AS clarificationCount,
              scoped.testLoopCount AS testLoopCount,
              scoped.compressionCount AS compressionCount,
              COALESCE(
                (
                  SELECT se.snippet
                  FROM events se
                  WHERE ${snippetClause}
                    AND se.snippet IS NOT NULL
                    AND se.event_type <> 'session_stop'
                  ORDER BY se.ts DESC, se.id DESC
                  LIMIT 1
                ),
                (
                  SELECT se2.snippet
                  FROM events se2
                  WHERE ${fallbackSnippetClause}
                    AND se2.snippet IS NOT NULL
                  ORDER BY se2.ts DESC, se2.id DESC
                  LIMIT 1
                )
              ) AS lastSnippet
            FROM scoped
            JOIN sessions s ON s.tool = scoped.tool AND s.session_id = scoped.sessionId
          ) session_rows
          ${finalWhere("", extraClauses)}
          ORDER BY ${orderBy}
          LIMIT ?
        `,
      )
      .all(...params, ...snippetParams, ...fallbackSnippetParams, limit) as SessionAggregateRow[];
  } else {
    const { where, params } = buildWhere(filters, "s.");
    rows = db
      .query(
        `
          SELECT *
          FROM (
            SELECT
              s.session_id AS sessionId,
              s.tool,
              s.project,
              s.started_at AS startedAt,
              s.ended_at AS endedAt,
              s.duration_seconds AS durationSeconds,
              s.stop_reason AS stopReason,
              s.event_count AS eventCount,
              s.failure_count AS failureCount,
              s.denial_count + s.auto_denial_count AS denialCount,
              s.clarification_count AS clarificationCount,
              s.test_loop_count AS testLoopCount,
              s.compression_count AS compressionCount,
              COALESCE(
                (
                  SELECT e.snippet
                  FROM events e
                  WHERE e.tool = s.tool AND e.session_id = s.session_id
                    AND e.snippet IS NOT NULL
                    AND e.event_type <> 'session_stop'
                  ORDER BY e.ts DESC, e.id DESC
                  LIMIT 1
                ),
                (
                  SELECT e.snippet
                  FROM events e
                  WHERE e.tool = s.tool AND e.session_id = s.session_id
                    AND e.snippet IS NOT NULL
                  ORDER BY e.ts DESC, e.id DESC
                  LIMIT 1
                )
              ) AS lastSnippet
            FROM sessions s
            ${where}
          ) session_rows
          ${finalWhere("", extraClauses)}
          ORDER BY ${orderBy}
          LIMIT ?
        `,
      )
      .all(...params, limit) as SessionAggregateRow[];
  }

  return rows.map((row) => ({
    ...row,
    status: classifySessionStatus(row),
  }));
}

function queryStopReasons(db: Database, filters: ReportFilters, limit: number): StopReasonSummary[] {
  if (!filters.project) {
    const { where, params } = buildWhere(filters);
    return db
      .query(`
        SELECT stop_reason AS stopReason, COUNT(*) AS sessions
        FROM sessions
        ${finalWhere(where, ["stop_reason IS NOT NULL"])}
        GROUP BY stop_reason
        ORDER BY sessions DESC, stop_reason ASC
        LIMIT ?
      `)
      .all(...params, limit) as StopReasonSummary[];
  }

  const { sql, params } = buildScopedSessionAggregate(filters);
  return db
    .query(`
      WITH scoped AS (${sql})
      SELECT s.stop_reason AS stopReason, COUNT(*) AS sessions
      FROM scoped
      JOIN sessions s ON s.tool = scoped.tool AND s.session_id = scoped.sessionId
      WHERE s.stop_reason IS NOT NULL
      GROUP BY s.stop_reason
      ORDER BY sessions DESC, s.stop_reason ASC
      LIMIT ?
    `)
    .all(...params, limit) as StopReasonSummary[];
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

  if (session.failureCount > 0) {
    parts.push(theme.danger(`fail=${session.failureCount}`));
  }
  if (session.denialCount > 0) {
    parts.push(theme.warning(`deny=${session.denialCount}`));
  }
  if (session.clarificationCount > 0) {
    parts.push(theme.info(`ask=${session.clarificationCount}`));
  }
  if (session.testLoopCount > 0) {
    parts.push(theme.warning(`loop=${session.testLoopCount}`));
  }
  if (session.compressionCount > 0) {
    parts.push(theme.warning(`compress=${session.compressionCount}`));
  }

  const snippet = truncateSnippet(session.lastSnippet);
  if (snippet) {
    parts.push(`${theme.dim("last=")}${snippet}`);
  }

  return `  ${parts.join(" ")}`;
}

export function generateReport(paths = resolvePaths(), filters: ReportFilters = {}): AgentSmithReport {
  rollupEvents(paths);

  const db = openDatabase(paths);
  try {
    const { where, params } = buildWhere(filters);
    const limit = filters.limit ?? 5;

    const totalEvents =
      (db.query(`SELECT COUNT(*) AS count FROM events ${where}`).get(...params) as { count: number } | null)?.count ??
      0;

    const totalSessions = queryTotalSessions(db, filters);
    const health = queryHealth(db, filters);

    const activeSessions = querySessionRows(
      db,
      filters,
      ["endedAt IS NULL"],
      "COALESCE(startedAt, '') ASC, sessionId ASC",
      limit,
    );

    const attentionSessions = querySessionRows(
      db,
      filters,
      ["(failureCount > 0 OR denialCount > 0 OR testLoopCount > 0 OR compressionCount > 0)"],
      [
        "CASE WHEN endedAt IS NULL THEN 0 ELSE 1 END ASC",
        "(failureCount + denialCount + testLoopCount + compressionCount) DESC",
        "COALESCE(endedAt, startedAt, '') DESC",
        "sessionId ASC",
      ].join(", "),
      limit,
    );

    const recentSessions = querySessionRows(
      db,
      filters,
      [],
      "COALESCE(endedAt, startedAt, '') DESC, sessionId ASC",
      limit,
    );

    const stopReasons = queryStopReasons(db, filters, limit);

    const failureHotspots = db
      .query(`
        SELECT
          COALESCE(snippet, event_type) AS snippet,
          COUNT(*) AS count,
          COUNT(DISTINCT json_array(tool, session_id)) AS sessions
        FROM events
        ${finalWhere(where, ["event_type IN ('tool_failure', 'command_failure', 'session_error', 'stop_failure')"])}
        GROUP BY COALESCE(snippet, event_type)
        ORDER BY count DESC, snippet ASC
        LIMIT ?
      `)
      .all(...params, limit) as FailureHotspot[];

    const tools = db
      .query(`
        SELECT tool, COUNT(*) AS events, COUNT(DISTINCT json_array(tool, session_id)) AS sessions
        FROM events
        ${where}
        GROUP BY tool
        ORDER BY events DESC, tool ASC
      `)
      .all(...params) as ToolSummary[];

    const eventTypes = db
      .query(`
        SELECT event_type AS eventType, COUNT(*) AS count, COUNT(DISTINCT json_array(tool, session_id)) AS sessions
        FROM events
        ${where}
        GROUP BY event_type
        ORDER BY count DESC, event_type ASC
        LIMIT ?
      `)
      .all(...params, limit) as EventTypeSummary[];

    const projectWhere = [where, where ? "AND project IS NOT NULL" : "WHERE project IS NOT NULL"]
      .filter(Boolean)
      .join(" ");

    const projects = db
      .query(`
        SELECT project, COUNT(*) AS events, COUNT(DISTINCT json_array(tool, session_id)) AS sessions
        FROM events
        ${projectWhere}
        GROUP BY project
        ORDER BY events DESC, project ASC
        LIMIT ?
      `)
      .all(...params, limit) as ProjectSummary[];

    const failureWhereClauses = [
      where ? where.replace(/^WHERE /, "") : "",
      "event_type IN ('tool_failure', 'command_failure', 'session_error', 'stop_failure')",
    ].filter(Boolean);

    const failureWhere = failureWhereClauses.length > 0 ? `WHERE ${failureWhereClauses.join(" AND ")}` : "";

    const recentFailures = db
      .query(`
        SELECT
          ts,
          tool,
          session_id AS sessionId,
          event_type AS eventType,
          project,
          snippet
        FROM events
        ${failureWhere}
        ORDER BY ts DESC
        LIMIT ?
      `)
      .all(...params, limit) as FailureSummary[];

    return {
      metricsDir: paths.metricsDir,
      totalEvents,
      totalSessions,
      health: {
        activeSessions: health.activeSessions,
        attentionSessions: health.attentionSessions,
        failures: {
          sessions: health.failureSessions,
          events: health.failureEvents,
        },
        permissionDenials: {
          sessions: health.denialSessions,
          events: health.denialEvents,
        },
        clarifications: {
          sessions: health.clarificationSessions,
          events: health.clarificationEvents,
        },
        testFailureLoops: {
          sessions: health.testLoopSessions,
          events: health.testLoopEvents,
        },
        contextCompressions: {
          sessions: health.compressionSessions,
          events: health.compressionEvents,
        },
      },
      activeSessions,
      attentionSessions,
      recentSessions,
      stopReasons,
      failureHotspots,
      tools,
      eventTypes,
      projects,
      recentFailures,
    };
  } finally {
    db.close();
  }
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
