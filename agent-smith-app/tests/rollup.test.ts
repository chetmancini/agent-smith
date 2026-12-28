import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs, { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEvent } from "../src/lib/events";
import { resolvePaths } from "../src/lib/paths";
import { generateReport } from "../src/lib/report";
import { rollupEvents } from "../src/lib/rollup";
import { appendEvent } from "../src/lib/store";

function readStoredOffset(dbFile: string, eventsFile: string): number | null {
  const db = new Database(dbFile, { readonly: true });
  try {
    const row = db.query("SELECT byte_offset FROM ingestion_state WHERE file_path = ?").get(eventsFile) as {
      byte_offset: number;
    } | null;
    return row?.byte_offset ?? null;
  } finally {
    db.close();
  }
}

describe("rollup and report", () => {
  let metricsDir: string;

  beforeEach(() => {
    metricsDir = mkdtempSync(join(tmpdir(), "agent-smith-app-"));
    process.env.METRICS_DIR = metricsDir;
  });

  afterEach(() => {
    delete process.env.METRICS_DIR;
    rmSync(metricsDir, { recursive: true, force: true });
  });

  test("rollup ingests JSONL events into SQLite and report summarizes them", () => {
    const paths = resolvePaths(process.env);

    appendEvent(
      paths,
      createEvent({
        eventType: "session_start",
        tool: "codex",
        sessionId: "session-a",
        metadata: { cwd: "/Users/chet/code/agent-smith" },
      }),
    );
    appendEvent(
      paths,
      createEvent({
        eventType: "command_failure",
        tool: "codex",
        sessionId: "session-a",
        metadata: {
          cwd: "/Users/chet/code/agent-smith",
          command: "npm test",
          error: "exit 1",
        },
      }),
    );
    appendEvent(
      paths,
      createEvent({
        eventType: "session_stop",
        tool: "codex",
        sessionId: "session-a",
        metadata: {
          cwd: "/Users/chet/code/agent-smith",
          stop_reason: "end_turn",
          duration_seconds: 12,
        },
      }),
    );
    appendEvent(
      paths,
      createEvent({
        eventType: "session_start",
        tool: "claude",
        sessionId: "session-b",
        metadata: { cwd: "/Users/chet/code/other-project" },
      }),
    );

    const result = rollupEvents(paths);
    expect(result.ingestedEvents).toBe(4);
    expect(result.skippedLines).toBe(0);

    const report = generateReport(paths, { limit: 10 });
    expect(report.totalEvents).toBe(4);
    expect(report.totalSessions).toBe(2);
    expect(report.health.activeSessions).toBe(1);
    expect(report.health.attentionSessions).toBe(1);
    expect(report.health.failures).toEqual({ sessions: 1, events: 1 });
    expect(report.tools).toEqual([
      { tool: "codex", events: 3, sessions: 1 },
      { tool: "claude", events: 1, sessions: 1 },
    ]);
    expect(report.attentionSessions[0]).toMatchObject({
      sessionId: "session-a",
      status: "attention",
      failureCount: 1,
      lastSnippet: "npm test",
    });
    expect(report.activeSessions[0]).toMatchObject({
      sessionId: "session-b",
      status: "active",
    });
    expect(report.stopReasons).toEqual([{ stopReason: "end_turn", sessions: 1 }]);
    expect(report.failureHotspots).toEqual([{ snippet: "npm test", count: 1, sessions: 1 }]);
    expect(report.projects[0]).toEqual({
      project: "agent-smith",
      events: 3,
      sessions: 1,
    });
    expect(report.recentFailures).toHaveLength(1);
    expect(report.recentFailures[0]?.snippet).toBe("npm test");
  });

  test("a failed insert stops the scan and rolls back earlier writes and the cursor", () => {
    const paths = resolvePaths();
    const start = createEvent({ eventType: "session_start", sessionId: "stream" });
    appendEvent(paths, start);
    const initial = rollupEvents(paths);
    appendEvent(paths, { ...start, event_type: "tool_attempt" });
    appendFileSync(paths.eventsFile, "bad\n");
    appendEvent(paths, { ...start, event_type: "tool_failure" });
    // This record extends well beyond the first read and should only be read in full on retry.
    appendEvent(paths, { ...start, event_type: "session_end", metadata: { detail: "🌿".repeat(40000) } });

    const db = new Database(paths.dbFile);
    try {
      db.exec(`CREATE TRIGGER reject_failure BEFORE INSERT ON events WHEN NEW.event_type = 'tool_failure'
        BEGIN SELECT RAISE(ABORT, 'test insert failure'); END;`);
      const reads = spyOn(fs, "readSync");
      try {
        expect(() => rollupEvents(paths)).toThrow("test insert failure");
        const bytes = reads.mock.results.reduce((sum, read) => sum + (read.type === "return" ? read.value : 0), 0);
        expect(bytes).toBeLessThan(fs.statSync(paths.eventsFile).size - initial.nextOffset);
      } finally {
        reads.mockRestore();
      }
      expect(readStoredOffset(paths.dbFile, paths.eventsFile)).toBe(initial.nextOffset);
      expect(db.query("SELECT event_type FROM events").values()).toEqual([["session_start"]]);
      expect(db.query("SELECT event_count FROM sessions").values()).toEqual([[1]]);
      expect(db.query("SELECT sum(count) FROM daily_rollup").values()).toEqual([[1]]);

      db.exec("DROP TRIGGER reject_failure");
      const nextOffset = fs.statSync(paths.eventsFile).size;
      expect(rollupEvents(paths)).toEqual({ ingestedEvents: 3, skippedLines: 1, nextOffset });
      expect(rollupEvents(paths)).toEqual({ ingestedEvents: 0, skippedLines: 0, nextOffset });
      expect(db.query("SELECT event_count, failure_count FROM sessions").values()).toEqual([[4, 1]]);
      expect(db.query("SELECT sum(count) FROM daily_rollup").values()).toEqual([[4]]);
    } finally {
      db.close();
    }
  });

  test("rollup resumes at the last LF across partial UTF-8 writes", () => {
    const paths = resolvePaths();
    const event = createEvent({ eventType: "session_start", sessionId: "東京" });
    appendEvent(paths, event);
    const offset = fs.statSync(paths.eventsFile).size;
    const next = Buffer.from(JSON.stringify({ ...event, event_type: "session_end" }));
    const split = next.indexOf("東") + 1;
    appendFileSync(paths.eventsFile, next.subarray(0, split));
    expect(rollupEvents(paths)).toEqual({ ingestedEvents: 1, skippedLines: 0, nextOffset: offset });
    expect(readStoredOffset(paths.dbFile, paths.eventsFile)).toBe(offset);

    appendFileSync(paths.eventsFile, next.subarray(split));
    expect(rollupEvents(paths)).toEqual({ ingestedEvents: 0, skippedLines: 0, nextOffset: offset });
    appendFileSync(paths.eventsFile, "\n");
    const nextOffset = offset + next.length + 1;
    expect(rollupEvents(paths)).toEqual({ ingestedEvents: 1, skippedLines: 0, nextOffset });
    expect(readStoredOffset(paths.dbFile, paths.eventsFile)).toBe(nextOffset);
    expect(rollupEvents(paths)).toEqual({ ingestedEvents: 0, skippedLines: 0, nextOffset });
  });

  test("an append leaves unrelated historical projects and daily totals untouched", () => {
    const paths = resolvePaths();
    const event = createEvent({
      eventType: "tool_attempt",
      tool: "codex",
      sessionId: "unrelated",
      timestamp: "2026-03-01T00:00:00Z",
    });
    appendEvent(paths, event);
    rollupEvents(paths);
    const db = new Database(paths.dbFile);
    try {
      db.exec(`
        CREATE TRIGGER reject_history BEFORE UPDATE ON events WHEN OLD.session_id='unrelated'
          BEGIN SELECT RAISE(ABORT, 'rewrote unrelated project'); END;
        CREATE TRIGGER reject_other_day BEFORE UPDATE ON daily_rollup WHEN OLD.date='2026-03-01'
          BEGIN SELECT RAISE(ABORT, 'recounted unrelated day'); END;
      `);
      appendEvent(paths, { ...event, session_id: "current", ts: "2026-03-02T00:00:00Z" });
      expect(rollupEvents(paths).ingestedEvents).toBe(1);
      expect(db.query("SELECT count, session_count FROM daily_rollup ORDER BY date").values()).toEqual([
        [1, 1],
        [1, 1],
      ]);
    } finally {
      db.close();
    }
  });

  test("rollup persists offset reset when events file is truncated without new events", () => {
    const paths = resolvePaths(process.env);

    appendEvent(
      paths,
      createEvent({
        eventType: "session_start",
        tool: "codex",
        sessionId: "session-a",
        metadata: { cwd: "/tmp/project-a" },
      }),
    );

    const initial = rollupEvents(paths);
    expect(initial.ingestedEvents).toBe(1);
    expect(readStoredOffset(paths.dbFile, paths.eventsFile)).toBe(initial.nextOffset);

    writeFileSync(paths.eventsFile, "");

    const reset = rollupEvents(paths);
    expect(reset).toEqual({
      ingestedEvents: 0,
      skippedLines: 0,
      nextOffset: 0,
    });
    expect(readStoredOffset(paths.dbFile, paths.eventsFile)).toBe(0);
  });

  test("project-filtered reports derive session coverage from matching events", () => {
    const paths = resolvePaths(process.env);

    appendEvent(
      paths,
      createEvent({
        eventType: "session_start",
        tool: "codex",
        sessionId: "session-multi",
        metadata: { cwd: "/tmp/project-a" },
      }),
    );
    appendEvent(
      paths,
      createEvent({
        eventType: "command_failure",
        tool: "codex",
        sessionId: "session-multi",
        metadata: {
          cwd: "/tmp/project-b",
          command: "npm test",
          error: "exit 1",
        },
      }),
    );
    appendEvent(
      paths,
      createEvent({
        eventType: "session_stop",
        tool: "codex",
        sessionId: "session-multi",
        metadata: {
          cwd: "/tmp/project-b",
          stop_reason: "end_turn",
          duration_seconds: 18,
        },
      }),
    );

    rollupEvents(paths);

    const report = generateReport(paths, { project: "project-b", limit: 10 });
    expect(report.totalEvents).toBe(2);
    expect(report.totalSessions).toBe(1);
    expect(report.health.activeSessions).toBe(0);
    expect(report.health.attentionSessions).toBe(1);
    expect(report.health.failures).toEqual({ sessions: 1, events: 1 });
    expect(report.attentionSessions).toHaveLength(1);
    expect(report.attentionSessions[0]).toMatchObject({
      sessionId: "session-multi",
      project: "project-b",
      status: "attention",
      eventCount: 2,
      failureCount: 1,
      lastSnippet: "npm test",
    });
    expect(report.recentSessions).toHaveLength(1);
    expect(report.stopReasons).toEqual([{ stopReason: "end_turn", sessions: 1 }]);
  });

  test("upgrades a shell database, preserves session costs and shares one incremental cursor", () => {
    const paths = resolvePaths(process.env);
    const legacy = new Database(paths.dbFile, { create: true });
    legacy.exec(`
      CREATE TABLE events(id INTEGER PRIMARY KEY, tool TEXT,session_id TEXT,ts TEXT,event_type TEXT, metadata TEXT);
      CREATE TABLE sessions(id INTEGER PRIMARY KEY, session_id TEXT UNIQUE, tool TEXT, started_at TEXT, stopped_at TEXT, event_count INTEGER, estimated_cost_usd REAL, cwd TEXT);
      CREATE VIEW reporting_sessions AS SELECT session_id, estimated_cost_usd FROM sessions;
      INSERT INTO sessions VALUES (1,'first','claude','2026-01-01T00:00:00Z',NULL,2,1.25,'/tmp/site');
      INSERT INTO events VALUES (1,'claude','first','2026-01-01T00:00:00Z','session_start','{"cwd":"/tmp/site"}'),
        (2,'claude','first','2026-01-01T00:00:02Z','tool_failure','{"command":"npm test"}');
    `);
    legacy.close();
    const report = generateReport(paths, { project: "site" });
    expect(report.totalEvents).toBe(2);
    expect(report.recentFailures[0]?.snippet).toBe("npm test");
    appendEvent(paths, createEvent({ tool: "claude", sessionId: "first", eventType: "permission_auto_denied" }));
    expect(rollupEvents(paths).ingestedEvents).toBe(1);
    appendEvent(
      paths,
      createEvent({ tool: "claude", sessionId: "first", eventType: "session_end", metadata: { reason: "exit" } }),
    );
    expect(rollupEvents(paths, { drain: true }).ingestedEvents).toBe(1);
    expect(readFileSync(paths.eventsFile, "utf8")).toBe("");
    expect(rollupEvents(paths).ingestedEvents).toBe(0);
    const current = generateReport(paths);
    expect(current.health.permissionDenials).toEqual({ events: 1, sessions: 1 });
    expect(current.health.activeSessions).toBe(0);
    expect(current.totalEvents).toBe(4);
    const db = new Database(paths.dbFile, { readonly: true });
    try {
      expect(db.query("SELECT estimated_cost_usd FROM reporting_sessions").get()).toEqual({ estimated_cost_usd: 1.25 });
    } finally {
      db.close();
    }
  });

  test("keeps partial writes across a shell drain and separates reused ids across hosts", () => {
    const paths = resolvePaths(process.env);
    const event = createEvent({
      tool: "codex",
      sessionId: "shared",
      eventType: "command_failure",
      metadata: { cwd: "/tmp/site", command: "codex-only" },
    });
    appendEvent(paths, event);
    const line = JSON.stringify({ ...event, tool: "pi", event_type: "session_start", metadata: { cwd: "/tmp/site" } });
    const original = readFileSync(paths.eventsFile, "utf8");
    writeFileSync(paths.eventsFile, original + line.slice(0, -2));
    expect(rollupEvents(paths, { drain: true }).ingestedEvents).toBe(1);
    expect(readFileSync(paths.eventsFile, "utf8")).toBe(original + line.slice(0, -2));
    writeFileSync(paths.eventsFile, `${original}${line}\n`);
    expect(rollupEvents(paths, { drain: true }).ingestedEvents).toBe(1);
    const report = generateReport(paths, { project: "site" });
    expect(report.totalSessions).toBe(2);
    expect(report.attentionSessions.map((row) => row.tool)).toEqual(["codex"]);
    expect(generateReport(paths, { tool: "pi" }).recentSessions[0]?.lastSnippet).toBeNull();
  });
});
