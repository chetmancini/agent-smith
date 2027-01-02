import { attentionCounters, sessionSignals } from "./session";
import { signals, signalEventTypes } from "./signals";

const distinctSessions = "count(DISTINCT json_array(tool,session_id)) AS sessions";
const counts = (column: string) =>
  `json_object('sessions',coalesce(sum(${column}>0),0),'events',coalesce(sum(${column}),0))`;

// A connection owns one read snapshot. Session identity always includes the host.
// A negative recent limit means every session, without materializing the list.
export const reportSql = {
  report_filters: "BEGIN; CREATE TEMP TABLE filters(tool TEXT, project TEXT, recent INTEGER);",
  report_scope: `
    CREATE TEMP VIEW matched AS
      SELECT e.* FROM events e, filters f
      WHERE (f.tool='' OR f.tool=e.tool) AND (f.project='' OR f.project=e.project);
    CREATE TEMP TABLE selected AS
      SELECT tool, session_id FROM matched WHERE (SELECT recent FROM filters)>=0
      GROUP BY tool, session_id ORDER BY max(ts) DESC, max(id) DESC LIMIT (SELECT recent FROM filters);
    CREATE TEMP VIEW scoped AS
      SELECT * FROM matched WHERE (SELECT recent FROM filters)<0
      OR (tool,session_id) IN (SELECT * FROM selected);
  `,
  report_roll: `
    CREATE TEMP VIEW roll AS
      SELECT s.tool, s.session_id AS sessionId, s.project, s.started_at AS startedAt,
        s.ended_at AS endedAt, s.duration_seconds AS durationSeconds, s.stop_reason AS stopReason,
        s.event_count AS eventCount, s.failure_count AS failureCount,
        s.denial_count+coalesce(s.auto_denial_count,0) AS denialCount,
        s.clarification_count AS clarificationCount, s.test_loop_count AS testLoopCount,
        s.compression_count AS compressionCount
      FROM sessions s, filters f
      WHERE (f.tool='' OR s.tool=f.tool)
        AND (f.recent<0 OR (s.tool,s.session_id) IN (SELECT * FROM selected));
  `,
  // A session can span projects. Its lifecycle belongs to the session, but its
  // reported counts and snippets must come from the matching events alone.
  report_project_roll: `
    CREATE TEMP TABLE roll AS
      SELECT s.tool, s.session_id AS sessionId, e.project,
        s.started_at AS startedAt, s.ended_at AS endedAt, s.duration_seconds AS durationSeconds,
        s.stop_reason AS stopReason, count(*) AS eventCount,
        ${signals
          .map((signal) => `sum(e.event_type IN (${signalEventTypes(signal)})) AS ${sessionSignals[signal].count}`)
          .join(",\n        ")}
      FROM scoped e JOIN sessions s USING(tool, session_id) GROUP BY s.tool,s.session_id;
  `,
  report_classified: `
    CREATE TEMP VIEW classified AS SELECT *,
      ${attentionCounters.map(({ count }) => count).join("+")} AS alerts
      FROM roll;
    CREATE TEMP VIEW failures AS SELECT * FROM scoped
      WHERE event_type IN (${signalEventTypes("failures")});
  `,
  report_summary: `
    SELECT (SELECT count(*) FROM scoped) AS totalEvents, count(*) AS totalSessions,
      json_object(
        'activeSessions',coalesce(sum(endedAt IS NULL),0),
        'attentionSessions',coalesce(sum(alerts>0),0),
        'failures',${counts("failureCount")},
        'permissionDenials',${counts("denialCount")},
        'clarifications',${counts("clarificationCount")},
        'testFailureLoops',${counts("testLoopCount")},
        'contextCompressions',${counts("compressionCount")}
      ) AS health
    FROM classified
  `,
  report_sessions: `
    SELECT sessionId, tool, project, startedAt, endedAt, durationSeconds, stopReason,
      eventCount, failureCount, denialCount, clarificationCount, testLoopCount, compressionCount,
      (SELECT snippet FROM scoped se WHERE se.tool=c.tool AND se.session_id=c.sessionId AND snippet IS NOT NULL
         ORDER BY event_type='session_stop', ts DESC, id DESC LIMIT 1) AS lastSnippet,
      CASE WHEN endedAt IS NULL THEN CASE WHEN alerts>0 THEN 'active-attention' ELSE 'active' END
        ELSE CASE WHEN alerts>0 THEN 'attention' ELSE 'completed' END END AS status
    FROM classified c
  `,
  report_active: "WHERE endedAt IS NULL ORDER BY coalesce(startedAt,'') ASC,sessionId ASC,tool ASC",
  report_attention:
    "WHERE alerts>0 ORDER BY endedAt IS NOT NULL, alerts DESC, coalesce(endedAt,startedAt,'') DESC, sessionId, tool",
  report_recent: "ORDER BY coalesce(endedAt,startedAt,'') DESC,sessionId,tool",
  report_stops: `
    SELECT stopReason, count(*) AS sessions FROM roll WHERE stopReason IS NOT NULL
    GROUP BY stopReason ORDER BY sessions DESC, stopReason LIMIT ?
  `,
  report_hotspots: `
    SELECT coalesce(snippet,event_type) AS snippet,count(*) AS count,${distinctSessions}
    FROM failures GROUP BY coalesce(snippet,event_type) ORDER BY count DESC,snippet LIMIT ?
  `,
  report_tools: `
    SELECT tool, count(*) AS events,${distinctSessions} FROM scoped GROUP BY tool ORDER BY events DESC, tool
  `,
  report_types: `
    SELECT event_type AS eventType,count(*) AS count,${distinctSessions} FROM scoped
    GROUP BY event_type ORDER BY count DESC,event_type LIMIT ?
  `,
  report_projects: `
    SELECT project,count(*) AS events,${distinctSessions} FROM scoped WHERE project IS NOT NULL
    GROUP BY project ORDER BY events DESC,project LIMIT ?
  `,
  report_failures: `
    SELECT ts,tool,session_id AS sessionId,event_type AS eventType,project,snippet
    FROM failures ORDER BY ts DESC,id DESC LIMIT ?
  `,
} as const;
