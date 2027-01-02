import { Database } from "bun:sqlite";
import { appendFileSync, readdirSync, renameSync, statSync, rmSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";

import { type AgentSmithEvent, eventSnippet, projectFromEvent, projectFromPath, parseEventLine } from "./events";
import { resolvePaths, type AgentSmithPaths, ensureMetricsLayout, hardenPrivateFile } from "./paths";
import { storageSql } from "./storage-sql";
import { type LogCursor, scanLog } from "./store";

export interface RollupResult {
  ingestedEvents: number;
  skippedLines: number;
  nextOffset: number;
}

function openDatabase(paths: AgentSmithPaths): Database {
  ensureMetricsLayout(paths);
  const db = new Database(paths.dbFile, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = WAL;");
  return db;
}

function eventFields(event: AgentSmithEvent) {
  const cwd = typeof event.metadata.cwd === "string" ? event.metadata.cwd : null;
  return [cwd, projectFromEvent(event), eventSnippet(event) || null] as const;
}

function initializeSchema(db: Database): void {
  db.exec(storageSql.schema_events);

  // Older shell and app databases used different columns and keyed sessions by id alone.
  const columns = (table: string) =>
    (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
  if (!columns("ingestion_state").includes("checkpoint"))
    db.exec("ALTER TABLE ingestion_state ADD COLUMN checkpoint TEXT");
  const eventColumns = columns("events");
  for (const key of ["cwd", "project", "snippet"]) {
    if (!eventColumns.includes(key)) db.exec(`ALTER TABLE events ADD COLUMN ${key} TEXT`);
  }
  const oldColumns = columns("sessions");
  const migrate =
    oldColumns.includes("session_id") &&
    !db.query("SELECT 1 FROM sqlite_master WHERE name = 'idx_sessions_tool_id'").get();
  if (migrate) {
    // Keep existing reporting views bound to the replacement table.
    db.exec("PRAGMA legacy_alter_table = ON; ALTER TABLE sessions RENAME TO legacy_sessions;");
  }
  db.exec(storageSql.schema_sessions);
  if (migrate) {
    const keys = db.query<{ columns: string | null }, []>(storageSql.legacy_session_columns).get()?.columns;
    if (!keys) throw new Error("No compatible session columns found for migration");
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
      backfill.run(...eventFields(event), row.id);
    }
    db.exec(storageSql.schema_backfill);
  }
  db.exec(storageSql.schema_indexes);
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
  if (migrate || version.user_version < 1) db.exec(storageSql.inherit_projects);
  if (version.user_version < 2) db.exec(storageSql.compact_events);
}

function storedCursor(db: Database, eventsFile: string): LogCursor {
  const row = db.query<{ byte_offset: number; checkpoint: string }, [string]>(storageSql.read_cursor).get(eventsFile);
  const nextOffset = row?.byte_offset ?? 0;
  if (!Number.isSafeInteger(nextOffset) || nextOffset < 0) throw Error("Invalid ingestion cursor");
  return { nextOffset, checkpoint: row?.checkpoint ?? "" };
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

// Only registered writers are covered. External appenders must also register before
// open and unregister after close, or a drain can miss writes to a renamed log.
function hasPendingWriter(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    const match = /^\.events-writer\.([1-9]\d*)\.[^.]+$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff) continue;
    const marker = join(dir, name);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        rmSync(marker, { force: true });
        continue;
      }
    }
    // A live or inaccessible owner may have closed its descriptor since the snapshot.
    if (statSync(marker, { throwIfNoEntry: false })) return true;
  }
  return false;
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
        const claim = drain && batches.length === 0 && canClaim(paths.eventsFile);
        if (claim) {
          const batch = `${paths.eventsFile}.processing.${Date.now()}.${process.pid}`;
          renameSync(paths.eventsFile, batch);
          appendFileSync(paths.eventsFile, "", { mode: 0o600 });
          batches.push(batch);
          const delay = Number(process.env.AGENT_SMITH_ROLLUP_AFTER_CLAIM_DELAY);
          if (delay > 0) Bun.sleepSync(delay * 1000);
        }

        const result = { ingestedEvents: 0, skippedLines: 0, nextOffset: 0 };
        // Snapshot after rename, even for leftover claims on ordinary rollups.
        // Later writers can only open the new log. The saved cursor still belongs
        // to the first unprocessed claim, so defer both it and the live log.
        if (batches.length && hasPendingWriter(paths.metricsDir)) {
          result.nextOffset = storedCursor(db, paths.eventsFile).nextOffset;
          return result;
        }
        const writeEvent = prepareEventWriter(db);
        const save = db.query(storageSql.save_offset);
        for (const file of claim ? batches : [...batches, paths.eventsFile]) {
          const batch = file !== paths.eventsFile;
          if (batch && storedCursor(db, file).nextOffset > 0) {
            processed.push(file);
            continue;
          }
          const cursor = scanLog(file, storedCursor(db, paths.eventsFile), (event) => {
            writeEvent(event);
            result.ingestedEvents++;
          });
          result.skippedLines += cursor.skippedLines;
          result.nextOffset = batch ? 0 : cursor.nextOffset;
          save.run(paths.eventsFile, result.nextOffset, batch ? "" : cursor.checkpoint);
          if (batch) {
            // A crash between commit and unlink must not replay a claimed batch.
            save.run(file, Math.max(1, cursor.nextOffset), "");
            processed.push(file);
          }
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
  db.exec(storageSql.aggregate_event);
  const insertEvent = db.query(storageSql.insert_event);

  return (event) => {
    insertEvent.run(
      event.ts,
      event.tool,
      event.session_id,
      event.event_type,
      JSON.stringify(event.metadata),
      ...eventFields(event),
    );
  };
}
