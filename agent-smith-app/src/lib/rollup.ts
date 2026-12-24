import { Database } from "bun:sqlite";
import { appendFileSync, readdirSync, renameSync, statSync, rmSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

import { type AgentSmithEvent, eventSnippet, projectFromEvent, projectFromPath, parseEventLine } from "./events";
import { resolvePaths, type AgentSmithPaths, ensureMetricsLayout, hardenPrivateFile } from "./paths";
import { scanEvents } from "./store";

export interface RollupResult {
  ingestedEvents: number;
  skippedLines: number;
  nextOffset: number;
}

const failureEvents = new Set(["tool_failure", "command_failure", "session_error", "stop_failure"]);

function openDatabase(paths: AgentSmithPaths): Database {
  ensureMetricsLayout(paths);
  const db = new Database(paths.dbFile, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  return db;
}

function initializeSchema(db: Database): void {
  db.exec(`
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
      last_ingested_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Older shell and app databases used different columns and keyed sessions by id alone.
  const columns = (table: string) =>
    (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
  const eventColumns = columns("events");
  for (const key of ["cwd", "project", "snippet"]) {
    if (!eventColumns.includes(key)) db.exec(`ALTER TABLE events ADD COLUMN ${key} TEXT`);
  }
  const oldColumns = columns("sessions");
  const migrate =
    oldColumns.length > 0 && !db.query("SELECT 1 FROM sqlite_master WHERE name = 'idx_sessions_tool_id'").get();
  if (migrate) {
    // Keep existing reporting views bound to the replacement table.
    db.exec("PRAGMA legacy_alter_table = ON; ALTER TABLE sessions RENAME TO legacy_sessions;");
  }
  db.exec(`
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
  `);
  if (migrate) {
    const keys = oldColumns.map((key) => `"${key.replaceAll('"', '""')}"`).join(",");
    db.exec(`INSERT INTO sessions (${keys}) SELECT ${keys} FROM legacy_sessions;
             DROP TABLE legacy_sessions;
             PRAGMA legacy_alter_table = OFF;`);
    const backfill = db.query("UPDATE events SET cwd=?, project=?, snippet=? WHERE id=?");
    for (const row of db
      .query("SELECT id, ts, tool, session_id, event_type, metadata FROM events")
      .iterate() as Iterable<{ id: number; metadata: string }>) {
      let metadata: unknown;
      try {
        metadata = JSON.parse(row.metadata);
      } catch {
        continue;
      }
      const event = parseEventLine(JSON.stringify({ ...row, metadata }));
      if (!event) continue;
      backfill.run(
        typeof event.metadata.cwd === "string" ? event.metadata.cwd : null,
        projectFromEvent(event),
        eventSnippet(event) || null,
        row.id,
      );
    }
    db.exec(`
      UPDATE sessions SET project = (SELECT project FROM events WHERE events.tool=sessions.tool
        AND events.session_id=sessions.session_id AND project IS NOT NULL ORDER BY id LIMIT 1),
        ended_at=COALESCE(ended_at, stopped_at),
        failure_count=(SELECT COUNT(*) FROM events WHERE events.tool=sessions.tool AND events.session_id=sessions.session_id
          AND event_type IN ('command_failure','tool_failure','stop_failure','session_error')),
        auto_denial_count=(SELECT COUNT(*) FROM events WHERE events.tool=sessions.tool AND events.session_id=sessions.session_id
          AND event_type='permission_auto_denied');
    `);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_tool_id ON sessions(tool, session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
    CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
    CREATE INDEX IF NOT EXISTS idx_events_project ON events(project);
    CREATE INDEX IF NOT EXISTS idx_events_bucket ON events(substr(ts, 1, 10), tool, event_type, session_id);
  `);
  const version = db.query("PRAGMA user_version").get() as { user_version: number };
  if (version.user_version < 1) {
    // Earlier rollups used only '/' for basenames. Use original directories to
    // recover mixed-separator labels, including those inherited by later events.
    for (const table of ["sessions", "events"]) {
      const rows = db
        .query(`
        SELECT id, cwd, project FROM ${table}
        WHERE instr(project, char(92)) OR project GLOB '[A-Za-z]:' OR cwd LIKE '//%'
      `)
        .iterate() as Iterable<{ id: number; cwd: string | null; project: string | null }>;
      const update = db.query(`UPDATE ${table} SET project=? WHERE id=?`);
      for (const row of rows) {
        const source = row.cwd || (table === "sessions" ? row.project : null);
        const project = source ? projectFromPath(source) : null;
        if (project !== row.project) update.run(project, row.id);
      }
    }
    db.exec("PRAGMA user_version = 1");
  }
  if (migrate || version.user_version < 1) inheritProjects(db);
}

// Shell hooks often supply cwd only on session_start. Keep explicit per-event projects.
function inheritProjects(db: Database): void {
  db.exec(`UPDATE events SET project = (SELECT project FROM sessions WHERE
    sessions.tool=events.tool AND sessions.session_id=events.session_id) WHERE project IS NULL`);
}

function getCurrentOffset(db: Database, eventsFile: string): number {
  const row = db.query("SELECT byte_offset FROM ingestion_state WHERE file_path = ?").get(eventsFile) as {
    byte_offset: number;
  } | null;

  return row?.byte_offset ?? 0;
}

function updateIngestionOffset(db: Database, eventsFile: string, nextOffset: number): void {
  db.query(`
    INSERT INTO ingestion_state (file_path, byte_offset)
    VALUES (?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      byte_offset = excluded.byte_offset,
      last_ingested_at = datetime('now')
  `).run(eventsFile, nextOffset);
}

function upsertDailyRollup(db: Database): void {
  db.exec(`
    UPDATE daily_rollup
    SET session_count = COALESCE((
      SELECT COUNT(DISTINCT events.session_id)
      FROM events
      WHERE substr(events.ts, 1, 10) = daily_rollup.date
        AND events.tool = daily_rollup.tool
        AND events.event_type = daily_rollup.event_type
    ), 0);
  `);
}

function canClaim(file: string): boolean {
  const size = statSync(file, { throwIfNoEntry: false })?.size;
  if (!size) return false;
  // Leave an unfinished line on the live file for the writer to complete.
  const fd = openSync(file, "r");
  try {
    const byte = Buffer.alloc(1);
    return readSync(fd, byte, 0, 1, size - 1) === 1 && byte[0] === 10;
  } finally {
    closeSync(fd);
  }
}

export function rollupEvents(paths = resolvePaths(), { drain = false } = {}): RollupResult {
  const db = openDatabase(paths);
  const processed: string[] = [];
  try {
    // Serialize the cursor read, optional shell batch claim and inserts under one writer lock.
    const result = db
      .transaction(() => {
        initializeSchema(db);
        const batches = readdirSync(paths.metricsDir)
          .filter((name) => name.startsWith("events.jsonl.processing."))
          .sort()
          .map((name) => join(paths.metricsDir, name));
        const claim = drain && canClaim(paths.eventsFile);
        if (claim) {
          const batch = `${paths.eventsFile}.processing.${Date.now()}.${process.pid}`;
          renameSync(paths.eventsFile, batch);
          appendFileSync(paths.eventsFile, "", { mode: 0o600 });
          batches.push(batch);
          const delay = Number(process.env.AGENT_SMITH_ROLLUP_AFTER_CLAIM_DELAY);
          if (delay > 0) Bun.sleepSync(delay * 1000);
        }

        const result = { ingestedEvents: 0, skippedLines: 0, nextOffset: 0 };
        const writeEvent = prepareEventWriter(db);
        for (const file of claim ? batches : [...batches, paths.eventsFile]) {
          const batch = file !== paths.eventsFile;
          if (batch && getCurrentOffset(db, file) > 0) {
            processed.push(file);
            continue;
          }
          const offset = getCurrentOffset(db, paths.eventsFile);
          const cursor = scanEvents(file, offset, (event) => {
            writeEvent(event);
            result.ingestedEvents++;
          });
          result.skippedLines += cursor.skippedLines;
          result.nextOffset = batch ? 0 : cursor.nextOffset;
          updateIngestionOffset(db, paths.eventsFile, result.nextOffset);
          if (batch) {
            // A crash between commit and unlink must not replay a claimed batch.
            updateIngestionOffset(db, file, Math.max(1, cursor.nextOffset));
            processed.push(file);
          }
        }
        if (result.ingestedEvents) {
          inheritProjects(db);
          upsertDailyRollup(db);
        }
        return result;
      })
      .immediate();
    hardenPrivateFile(paths.dbFile);
    for (const file of processed) {
      rmSync(file, { force: true });
      db.query("DELETE FROM ingestion_state WHERE file_path=?").run(file);
    }
    return result;
  } finally {
    db.close();
  }
}

function prepareEventWriter(db: Database): (event: AgentSmithEvent) => void {
  const insertEvent = db.query(`
      INSERT INTO events (ts, tool, session_id, event_type, metadata, cwd, project, snippet)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

  const insertDaily = db.query(`
      INSERT INTO daily_rollup (date, tool, event_type, count, session_count, sample_metadata)
      VALUES (?, ?, ?, 1, 1, ?)
      ON CONFLICT(date, tool, event_type) DO UPDATE SET
        count = daily_rollup.count + 1,
        sample_metadata = excluded.sample_metadata
    `);

  const upsertSession = db.query(`
      INSERT INTO sessions (
        session_id,
        tool,
        started_at,
        stopped_at,
        ended_at,
        duration_seconds,
        stop_reason,
        event_count,
        failure_count,
        clarification_count,
        test_loop_count,
        denial_count,
        compression_count,
        auto_denial_count,
        end_reason,
        cwd,
        project
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        project = COALESCE(sessions.project, excluded.project)
    `);

  return (event) => {
    const metadataJson = JSON.stringify(event.metadata);
    const cwd = typeof event.metadata.cwd === "string" ? event.metadata.cwd : null;
    const project = projectFromEvent(event);
    const snippet = eventSnippet(event);

    insertEvent.run(
      event.ts,
      event.tool,
      event.session_id,
      event.event_type,
      metadataJson,
      cwd,
      project,
      snippet.length > 0 ? snippet : null,
    );

    insertDaily.run(event.ts.slice(0, 10), event.tool, event.event_type, metadataJson);

    const isSessionEnd = event.event_type === "session_end";
    const isSessionStop = event.event_type === "session_stop";
    upsertSession.run(
      event.session_id,
      event.tool,
      event.event_type === "session_start" ? event.ts : null,
      isSessionStop ? event.ts : null,
      isSessionStop || isSessionEnd ? event.ts : null,
      (isSessionStop || isSessionEnd) && typeof event.metadata.duration_seconds === "number"
        ? event.metadata.duration_seconds
        : null,
      isSessionStop && typeof event.metadata.stop_reason === "string" ? event.metadata.stop_reason : null,
      failureEvents.has(event.event_type) ? 1 : 0,
      event.event_type === "clarifying_question" ? 1 : 0,
      event.event_type === "test_failure_loop" ? 1 : 0,
      event.event_type === "permission_denied" ? 1 : 0,
      event.event_type === "context_compression" ? 1 : 0,
      event.event_type === "permission_auto_denied" ? 1 : 0,
      isSessionEnd && typeof event.metadata.reason === "string" ? event.metadata.reason : null,
      cwd,
      project,
    );
  };
}
