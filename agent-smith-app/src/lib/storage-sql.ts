import { signalEventTypes } from "./signals";

// Shared with the native CLI at build time. Keep positional binds in sync with both writers.
// Keep the indexed expressions and view identical so SQLite can read the
// projection from index pages without fetching or parsing each JSON document.
const operation = `CASE WHEN json_valid(metadata) AND json_type(metadata,'$.tool_name')='text'
  THEN nullif(substr(trim(json_extract(metadata,'$.tool_name')),1,80),'') END`;
const callId = `CASE WHEN event_type IN ('command_failure','tool_failure') AND json_valid(metadata)
  THEN json_extract(metadata,'$.tool_use_id') END`;

export const storageSql = {
  schema_events: `
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      tool TEXT NOT NULL,
      session_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      metadata TEXT NOT NULL,
      cwd TEXT,
      project TEXT,
      snippet TEXT,
      ingested_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
    CREATE INDEX IF NOT EXISTS idx_events_tool ON events(tool);
    CREATE INDEX IF NOT EXISTS idx_events_event_type ON events(event_type);
    CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id);

    CREATE TABLE IF NOT EXISTS daily_rollup (
      date TEXT NOT NULL,
      tool TEXT NOT NULL,
      event_type TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      session_count INTEGER NOT NULL DEFAULT 0,
      sample_metadata TEXT,
      PRIMARY KEY(date, tool, event_type)
    );

    CREATE TABLE IF NOT EXISTS ingestion_state (
      file_path TEXT PRIMARY KEY,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      checkpoint TEXT,
      last_ingested_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `,
  // The prefix supports both session lookups and daily rollup's first-event
  // check. Keep the old session index name for clients using INDEXED BY.
  compact_events: `
    DROP INDEX IF EXISTS idx_events_bucket;
    DROP INDEX IF EXISTS idx_events_session_id;
    CREATE INDEX idx_events_session_id ON events(
      session_id,tool,substr(ts, 1, 10),event_type,id,ts,project,${operation},${callId}
    );
    CREATE VIEW IF NOT EXISTS event_fields AS SELECT id,ts,tool,session_id,project,event_type,
      ${operation} AS operation,${callId} AS call_id
      FROM events INDEXED BY idx_events_session_id;
    PRAGMA user_version=2;
  `,
  schema_sessions: `
    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      started_at TEXT,
      stopped_at TEXT,
      ended_at TEXT,
      duration_seconds INTEGER,
      stop_reason TEXT,
      event_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      clarification_count INTEGER NOT NULL DEFAULT 0,
      test_loop_count INTEGER NOT NULL DEFAULT 0,
      denial_count INTEGER NOT NULL DEFAULT 0,
      compression_count INTEGER NOT NULL DEFAULT 0,
      cwd TEXT,
      project TEXT,
      end_reason TEXT,
      auto_denial_count INTEGER DEFAULT 0,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_create_tokens INTEGER DEFAULT 0,
      estimated_cost_usd REAL DEFAULT 0.0,
      model TEXT,
      assistant_turns INTEGER DEFAULT 0
    );
  `,
  legacy_session_columns: `
    SELECT group_concat(name) AS columns FROM pragma_table_info('sessions')
    WHERE name IN (SELECT name FROM pragma_table_info('legacy_sessions'))
  `,
  schema_backfill: `
    UPDATE sessions SET project = (SELECT project FROM events WHERE events.tool=sessions.tool
      AND events.session_id=sessions.session_id AND project IS NOT NULL ORDER BY id LIMIT 1),
      ended_at=COALESCE(ended_at, stopped_at),
      failure_count=(SELECT COUNT(*) FROM events WHERE events.tool=sessions.tool AND events.session_id=sessions.session_id
        AND event_type IN (${signalEventTypes("failures")})),
      auto_denial_count=(SELECT COUNT(*) FROM events WHERE events.tool=sessions.tool AND events.session_id=sessions.session_id
        AND event_type='permission_auto_denied');

    WITH buckets AS (
      SELECT substr(ts, 1, 10) AS day, tool, event_type, count(*) AS n,
        count(DISTINCT session_id) AS sessions, max(id) AS latest
      FROM events GROUP BY day, tool, event_type
    )
    INSERT OR REPLACE INTO daily_rollup (date, tool, event_type, count, session_count, sample_metadata)
      SELECT b.day, b.tool, b.event_type, b.n, b.sessions, e.metadata
      FROM buckets b JOIN events e ON e.id = b.latest;
  `,
  schema_indexes: `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_tool_id ON sessions(tool, session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
    CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
    CREATE INDEX IF NOT EXISTS idx_events_project ON events(project);
  `,
  inherit_projects: `
    UPDATE events SET project = (SELECT project FROM sessions WHERE
        sessions.tool=events.tool AND sessions.session_id=events.session_id) WHERE project IS NULL
  `,
  // Legacy versions can still advance byte_offset without updating a checkpoint.
  read_cursor: `
    SELECT byte_offset, CASE WHEN checkpoint LIKE byte_offset || ':%' THEN checkpoint ELSE '' END AS checkpoint
    FROM ingestion_state WHERE file_path=?
  `,
  save_offset: `
    INSERT INTO ingestion_state (file_path, byte_offset, checkpoint)
    VALUES (?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      checkpoint = excluded.checkpoint,
      last_ingested_at = datetime('now')
  `,
  // Hooks may supply cwd only on session_start, even when that arrives late.
  // Use the first known session project only for events without an explicit one.
  insert_event: `
    INSERT INTO events (ts, tool, session_id, event_type, metadata, cwd, project, snippet)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6,
      COALESCE(?7, (SELECT project FROM sessions WHERE tool=?2 AND session_id=?3)), ?8)
  `,
  // Both writers insert a single event. Only a rollup connection maintains
  // derived tables, so older clients opening this database cannot double count.
  aggregate_event: `
    CREATE TEMP TRIGGER IF NOT EXISTS inherit_session_project AFTER UPDATE OF project ON main.sessions
    WHEN OLD.project IS NULL AND NEW.project IS NOT NULL
    BEGIN
      UPDATE events SET project = NEW.project
      WHERE session_id = NEW.session_id AND tool = NEW.tool AND project IS NULL;
    END;

    CREATE TEMP TRIGGER IF NOT EXISTS aggregate_event AFTER INSERT ON main.events
    BEGIN
      INSERT INTO daily_rollup (date, tool, event_type, count, session_count, sample_metadata)
      VALUES (substr(NEW.ts, 1, 10), NEW.tool, NEW.event_type, 1, 1, NEW.metadata)
      ON CONFLICT(date, tool, event_type) DO UPDATE SET
        count = daily_rollup.count + 1,
        session_count = daily_rollup.session_count + NOT EXISTS (
          SELECT 1 FROM events
          WHERE substr(ts, 1, 10) = excluded.date AND tool = NEW.tool AND event_type = NEW.event_type
            AND session_id = NEW.session_id AND id < NEW.id
        ),
        sample_metadata = excluded.sample_metadata;

      INSERT INTO sessions (
        session_id, tool, started_at, stopped_at, ended_at, duration_seconds, stop_reason,
        event_count, failure_count, clarification_count, test_loop_count, denial_count,
        compression_count, auto_denial_count, end_reason, cwd, project
      ) VALUES (
        NEW.session_id, NEW.tool,
        CASE WHEN NEW.event_type = 'session_start' THEN NEW.ts END,
        CASE WHEN NEW.event_type = 'session_stop' THEN NEW.ts END,
        CASE WHEN NEW.event_type IN ('session_stop', 'session_end') THEN NEW.ts END,
        CASE WHEN NEW.event_type IN ('session_stop', 'session_end')
          AND json_type(NEW.metadata, '$.duration_seconds') IN ('integer', 'real')
          THEN json_extract(NEW.metadata, '$.duration_seconds') END,
        CASE WHEN NEW.event_type = 'session_stop' AND json_type(NEW.metadata, '$.stop_reason') = 'text'
          THEN json_extract(NEW.metadata, '$.stop_reason') END,
        1,
        NEW.event_type IN (${signalEventTypes("failures")}),
        NEW.event_type = 'clarifying_question',
        NEW.event_type = 'test_failure_loop',
        NEW.event_type = 'permission_denied',
        NEW.event_type = 'context_compression',
        NEW.event_type = 'permission_auto_denied',
        CASE WHEN NEW.event_type = 'session_end' AND json_type(NEW.metadata, '$.reason') = 'text'
          THEN json_extract(NEW.metadata, '$.reason') END,
        NEW.cwd, NEW.project
      )
      ON CONFLICT(tool, session_id) DO UPDATE SET
        end_reason = COALESCE(excluded.end_reason, sessions.end_reason),
        auto_denial_count = COALESCE(sessions.auto_denial_count, 0) + excluded.auto_denial_count,
        started_at = COALESCE(sessions.started_at, excluded.started_at),
        stopped_at = COALESCE(excluded.stopped_at, sessions.stopped_at),
        ended_at = COALESCE(excluded.ended_at, sessions.ended_at),
        duration_seconds = COALESCE(excluded.duration_seconds, sessions.duration_seconds),
        stop_reason = COALESCE(excluded.stop_reason, sessions.stop_reason),
        event_count = sessions.event_count + 1,
        failure_count = sessions.failure_count + excluded.failure_count,
        clarification_count = sessions.clarification_count + excluded.clarification_count,
        test_loop_count = sessions.test_loop_count + excluded.test_loop_count,
        denial_count = sessions.denial_count + excluded.denial_count,
        compression_count = sessions.compression_count + excluded.compression_count,
        cwd = COALESCE(sessions.cwd, excluded.cwd),
        project = COALESCE(sessions.project, excluded.project);
    END;
  `,
  schema_history: `
    CREATE TABLE IF NOT EXISTS recommendation_history (
      repo_root TEXT NOT NULL,
      tool TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      recommendation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      priority TEXT NOT NULL,
      category TEXT NOT NULL,
      target_files_json TEXT NOT NULL,
      action_count INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      last_seen_run_id TEXT,
      last_state TEXT NOT NULL DEFAULT 'seen',
      last_summary TEXT,
      total_attempts INTEGER NOT NULL DEFAULT 0,
      resolved_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      stalled_count INTEGER NOT NULL DEFAULT 0,
      regression_count INTEGER NOT NULL DEFAULT 0,
      last_attempted_at TEXT,
      last_resolved_at TEXT,
      PRIMARY KEY (repo_root, tool, fingerprint)
    );

    CREATE INDEX IF NOT EXISTS idx_recommendation_history_scope
      ON recommendation_history(repo_root, tool, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS recommendation_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_root TEXT NOT NULL,
      tool TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      run_id TEXT NOT NULL,
      iteration_index INTEGER NOT NULL,
      recorded_at TEXT NOT NULL,
      state TEXT NOT NULL,
      recommendation_id TEXT NOT NULL,
      title TEXT NOT NULL,
      apply_summary TEXT NOT NULL,
      evaluation_summary TEXT,
      changed_files_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS review_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_root TEXT NOT NULL,
      tool TEXT NOT NULL,
      project TEXT NOT NULL,
      recommendation_id TEXT NOT NULL,
      proposal TEXT NOT NULL,
      targets TEXT,
      created_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      superseded INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_review_scope ON review_queue(repo_root, tool, project, recommendation_id);

    CREATE TABLE IF NOT EXISTS review_claims (
      review_id INTEGER PRIMARY KEY REFERENCES review_queue(id),
      hostname TEXT NOT NULL,
      pid INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recommendation_signals (
      attempt_id INTEGER PRIMARY KEY REFERENCES recommendation_attempts(id),
      signal TEXT NOT NULL,
      project TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_recommendation_attempts_scope
      ON recommendation_attempts(repo_root, tool, fingerprint, recorded_at DESC);
  `,
} as const;
