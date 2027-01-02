// Exercise the actual entry points, never a user's metrics directory or host configuration.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fixture, MiB } from "../agent-smith-app/benchmarks/telemetry/fixture";

const root = mkdtempSync(join(tmpdir(), "smith-compare-"));
const cli = resolve(import.meta.dir, "../agent-smith-app/src/cli.ts");
const binary = join(import.meta.dir, "agent-smith");
const systems = ["typescript", "blood"] as const;
type System = (typeof systems)[number];
const dir = (system: System) => join(root, system);
const log = (system: System) => join(dir(system), "events.jsonl");

function run(system: System, args: string[], success = true, stdin = "", metrics = dir(system)) {
  const cmd = system === "blood" ? [binary] : [process.execPath, cli];
  if (system === "typescript" && args.includes("--drain")) {
    cmd[1] = join(import.meta.dir, "../agent-smith-app/src/rollup-batch.ts");
    args = [];
  }
  const start = performance.now();
  const result = Bun.spawnSync([...cmd, ...args], {
    env: { HOME: root, METRICS_DIR: metrics, PATH: process.env.PATH, NO_COLOR: "1" },
    cwd: root,
    stdin: Buffer.from(stdin),
  });
  const ms = performance.now() - start;
  const rss = result.resourceUsage.maxRSS / MiB;
  assert.equal(result.exitCode === 0, success, `${system} ${args[0]}: ${result.stderr.toString()}`);
  return { stdout: result.stdout.toString().replaceAll(metrics, "<metrics>"), ms, rss };
}

function compare(...args: string[]) {
  const values = systems.map((system) => {
    const data = JSON.parse(run(system, args).stdout);
    if (args[0] === "dashboard") delete data.generatedAt;
    return data;
  });
  assert.deepEqual(values[1], values[0], args.join(" "));
  return values[0];
}

function database<T>(system: System, fn: (db: Database) => T) {
  const db = new Database(join(dir(system), "rollup.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function compareRows() {
  // Iterate in lockstep so large inputs do not require two in-memory result sets.
  // Never print private telemetry when reporting a difference.
  const queries = {
    events: "SELECT id,ts,tool,session_id,event_type,metadata,cwd,project,snippet FROM events ORDER BY id",
    sessions: "SELECT * FROM sessions ORDER BY id",
    daily_rollup: "SELECT * FROM daily_rollup ORDER BY date,tool,event_type",
    ingestion_state: "SELECT byte_offset FROM ingestion_state ORDER BY file_path",
  };
  database("typescript", (ts) =>
    database("blood", (native) => {
      for (const [table, sql] of Object.entries(queries)) {
        const expected = ts.query(sql).iterate();
        let index = 0;
        for (const row of native.query(sql).iterate()) {
          const next = expected.next();
          index++;
          if (next.done || !isDeepStrictEqual(row, next.value)) throw new Error(`${table} differs at row ${index}`);
        }
        if (!expected.next().done) throw new Error(`${table} is missing rows after ${index}`);
      }
    }),
  );
}

function replay(path: string) {
  if (!path || !statSync(path).isFile()) throw new Error("Expected --log PATH to a JSONL file");
  for (const system of systems) mkdirSync(dir(system));
  // Take one snapshot so both readers see exactly the same bytes.
  copyFileSync(path, log("typescript"));
  copyFileSync(log("typescript"), log("blood"));
  for (const phase of ["first read", "resume"]) {
    const results = systems.map((system) => {
      const { stdout, ms, rss } = run(system, ["rollup", "--json"]);
      console.log(`${phase} ${system}: ${ms.toFixed(2)} ms, ${rss.toFixed(2)} MiB peak RSS`);
      return JSON.parse(stdout);
    });
    assert.deepEqual(results[1], results[0]);
    if (phase === "resume") assert.equal(results[0].ingestedEvents, 0);
    console.log(JSON.stringify(results[0]));
  }
  compareRows();
  console.log("✓ matching events, sessions, daily totals and cursors");
}

function checkIngestion() {
  compare("paths", "--json");
  compare("rollup", "--json");
  const ts = "2026-02-01T14:00:00+02:00";
  const info = ["--session-hint", "same id 🌿", "--ts", ts];
  for (const tool of ["codex", "pi", "claude", "grok", "gemini", "opencode", "custom"]) {
    const flags = ["--tool", tool, ...info];
    compare("emit", "session_start", ...flags, "--metadata", JSON.stringify({ cwd: "C:\\work\\東京" }));
    compare(
      "emit",
      "tool_attempt",
      ...flags,
      "--metadata",
      JSON.stringify({ tool_name: "shell", command: "echo 'hello'" }),
    );
    compare("emit", "tool_failure", ...flags, "--metadata", JSON.stringify({ error: "broken\n🌿" }));
    if (tool !== "pi")
      compare("emit", "session_stop", ...flags, "--metadata", '{"duration_seconds":20,"stop_reason":"ok"}');
  }
  assert.deepEqual(readFileSync(log("blood")), readFileSync(log("typescript")));
  const row = Buffer.from(
    `${JSON.stringify({
      ts,
      tool: "pi",
      session_id: "x",
      event_type: "permission_auto_denied",
      metadata: { cwd: "/tmp/project", command: `${"x".repeat(150000)}🌿` },
    })}\n`,
  );
  const split = row.indexOf("🌿") + 1;
  for (const system of systems) {
    appendFileSync(log(system), "\r\n \t\nbad\n{}\n");
    appendFileSync(log(system), row.subarray(0, split));
  }
  const first = compare("rollup", "--json");
  assert.equal(first.skippedLines, 2);
  assert.equal(first.nextOffset, statSync(log("blood")).size - split);
  compareRows();
  for (const system of systems) appendFileSync(log(system), row.subarray(split, -1));
  assert.deepEqual(compare("rollup", "--json"), { ...first, skippedLines: 0, ingestedEvents: 0 });
  for (const system of systems) appendFileSync(log(system), "\n");
  assert.equal(compare("rollup", "--json").ingestedEvents, 1);
  assert.equal(compare("rollup", "--json").ingestedEvents, 0);
  compareRows();
  console.log("✓ identical emits, byte offsets, partial UTF-8, multi-block records and SQLite rows");
}

// The two engines now share aggregation SQL. Check the contract independently
// so a bad event mapping cannot pass by producing the same wrong rows twice.
function checkAggregates() {
  for (const system of systems) {
    database(system, (db) => {
      assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE type='trigger'").get(), null);
      assert.deepEqual(
        db
          .query(`SELECT event_count,failure_count,duration_seconds,stop_reason,ended_at
                  FROM sessions WHERE tool='codex'`)
          .values(),
        [[4, 1, 20, "ok", "2026-02-01T12:00:00.000Z"]],
      );
      assert.deepEqual(db.query("SELECT auto_denial_count,denial_count FROM sessions WHERE session_id='x'").values(), [
        [1, 0],
      ]);
      assert.deepEqual(db.query("SELECT sum(count),sum(session_count) FROM daily_rollup").values(), [[28, 28]]);
    });
  }
}

function checkIncrementalAggregates() {
  const event = (tool: string, session_id: string, cwd?: string) =>
    JSON.stringify({ ts: "2026-03-01T01:00:00Z", tool, session_id, event_type: "tool_attempt", metadata: { cwd } });
  const first = [event("pi", "shared"), event("codex", "shared")];
  const later = [
    event("pi", "shared", "/tmp/site"),
    event("pi", "other"),
    event("pi", "shared", "/tmp/explicit"),
    event("pi", "shared"),
  ];
  for (const rows of [first, later]) {
    for (const system of systems) appendFileSync(log(system), `${rows.join("\n")}\n`);
    assert.equal(compare("rollup", "--json").ingestedEvents, rows.length);
  }
  compareRows();
  database("blood", (db) => {
    assert.deepEqual(
      db.query("SELECT tool,count,session_count FROM daily_rollup WHERE date='2026-03-01' ORDER BY tool").values(),
      [
        ["codex", 1, 1],
        ["pi", 5, 2],
      ],
    );
    assert.deepEqual(db.query("SELECT project FROM events WHERE session_id='shared' ORDER BY id").values(), [
      ["site"],
      [null],
      ["site"],
      ["explicit"],
      ["site"],
    ]);
  });
  console.log("✓ distinct sessions across batches and late project inheritance scoped by host");
}

function checkRollback() {
  for (const system of systems) {
    database(system, (db) =>
      // Upgrade the previous layout in the same transaction as the failing batch.
      db.exec(`
      DROP VIEW event_fields;
      DROP INDEX idx_events_session_id;
      CREATE INDEX idx_events_session_id ON events(session_id);
      CREATE INDEX idx_events_bucket ON events(substr(ts,1,10),tool,event_type,session_id);
      PRAGMA user_version=1;
      CREATE TRIGGER reject_end BEFORE INSERT ON sessions WHEN NEW.ended_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'test insert failure'); END;`),
    );
    for (const type of ["tool_attempt", "session_end"]) {
      run(
        system,
        ["emit", type, "--session-id", "retry", "--ts", "2026-01-01T00:00:00Z", "--metadata-stdin"],
        true,
        "{}",
      );
    }
    run(system, ["rollup", "--json"], false);
    database(system, (db) => {
      assert.equal(db.query("SELECT 1 FROM events WHERE session_id='retry'").get(), null);
      assert.equal(db.query("SELECT 1 FROM sessions WHERE session_id='retry'").get(), null);
      assert.equal(db.query("SELECT 1 FROM daily_rollup WHERE date='2026-01-01'").get(), null);
      assert.deepEqual(db.query("PRAGMA user_version").values(), [[1]]);
      assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE name='event_fields'").get(), null);
      db.exec("DROP TRIGGER reject_end");
    });
  }
  compareRows();
  assert.equal(compare("rollup", "--json").ingestedEvents, 2);
  compareRows();
  for (const system of systems) {
    database(system, (db) => {
      assert.deepEqual(db.query("PRAGMA user_version").values(), [[2]]);
      assert.deepEqual(
        db.query("SELECT count(*) FROM event_fields").values(),
        db.query("SELECT count(*) FROM events").values(),
      );
      assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE name='idx_events_bucket'").get(), null);
      assert.deepEqual(db.query("PRAGMA integrity_check").values(), [["ok"]]);
    });
    writeFileSync(log(system), "bad\n");
  }
  assert.deepEqual(compare("rollup", "--json"), { ingestedEvents: 0, skippedLines: 1, nextOffset: 4 });
  console.log("✓ failed insert rolled back, retry inserted exactly once, truncation reset the cursor");
}

function checkReports() {
  for (const flags of [[], ["--tool", "pi"], ["--project", "東京"], ["--tool", "absent"]]) {
    compare("report", "--format", "json", ...flags);
    compare("dashboard", "--format", "json", ...flags);
  }
  console.log("✓ JSON reports and dashboards across unfiltered, tool, project and empty scopes");
}

function checkLogReplacement() {
  const row = (session_id: string) =>
    `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", tool: "pi", session_id, event_type: "session_start", metadata: { text: "🌿".repeat(100) } })}\n`;
  for (const system of systems) {
    const other = system === "blood" ? "typescript" : "blood";
    const file = log(system);
    const ingest = (runtime: System) =>
      JSON.parse(run(runtime, ["rollup", "--json"], true, "", dir(system)).stdout).ingestedEvents;
    rmSync(dir(system), { recursive: true });
    mkdirSync(dir(system));
    writeFileSync(file, row("a"));
    database(system, (db) => {
      db.exec("CREATE TABLE ingestion_state(file_path TEXT PRIMARY KEY,byte_offset INTEGER,last_ingested_at TEXT)");
      db.query("INSERT INTO ingestion_state(file_path,byte_offset) VALUES (?,?)").run(file, statSync(file).size);
    });
    assert.equal(ingest(system), 0, "upgrading must not replay a legacy offset");
    writeFileSync(file, row("b"));
    assert.equal(ingest(other), 1, "a same-size rewrite can leave the final 128 bytes unchanged");
    appendFileSync(file, row("c"));
    assert.equal(ingest(system), 1, "cross-runtime append");
    // An old binary can commit a newer offset without knowing about the checkpoint.
    appendFileSync(file, row("d"));
    database(system, (db) => db.query("UPDATE ingestion_state SET byte_offset=?").run(statSync(file).size));
    assert.equal(ingest(other), 0);
    writeFileSync(file, row("e") + row("f") + row("g") + row("h").trimEnd());
    assert.equal(ingest(system), 3, "larger replacement with an unfinished tail");
    appendFileSync(file, "\n");
    assert.equal(ingest(other), 1);
    // A distinct inode may reuse both sampled regions.
    const replacement = `${file}.new`;
    writeFileSync(replacement, row("e") + row("i") + row("j") + row("h"));
    renameSync(replacement, file);
    run(system, ["rollup", "--drain"]);
    database(system, (db) =>
      assert.deepEqual(db.query("SELECT session_id FROM events ORDER BY id").values().flat(), [
        "b",
        "c",
        "e",
        "f",
        "g",
        "h",
        "e",
        "i",
        "j",
        "h",
      ]),
    );
  }
  console.log("✓ legacy and mixed-version cursors, cross-runtime appends, in-place rewrites and rotated drains");
}

function checkMigrationAndDrain() {
  for (const system of systems) {
    rmSync(dir(system), { recursive: true });
    mkdirSync(dir(system));
    database(system, (db) =>
      db.exec(`
      CREATE TABLE events(id INTEGER PRIMARY KEY, tool TEXT,session_id TEXT,ts TEXT,event_type TEXT,metadata TEXT);
      CREATE TABLE sessions(id INTEGER PRIMARY KEY, session_id TEXT UNIQUE, tool TEXT, started_at TEXT, stopped_at TEXT,
        event_count INTEGER, estimated_cost_usd REAL, cwd TEXT);
      CREATE VIEW reporting_sessions AS SELECT session_id, estimated_cost_usd FROM sessions;
      INSERT INTO sessions VALUES (1,'older','claude','2026-01-01T00:00:00Z',NULL,2,1.25,'/tmp/site');
      INSERT INTO events VALUES (1,'claude','older','2026-01-01T00:00:00Z','session_start','{"cwd":"/tmp/site"}'),
        (2,'claude','older','2026-01-01T00:00:02Z','tool_failure','{"command":"npm test"}');`),
    );
  }
  const report = compare("report", "--project", "site", "--format", "json");
  assert.equal(report.totalEvents, 2);
  assert.equal(report.recentFailures[0].snippet, "npm test");
  compareRows();
  for (const system of systems) {
    const flags = ["--tool", "claude", "--session-id", "older", "--ts", "2026-01-01T01:00:00Z"];
    run(system, ["emit", "tool_attempt", ...flags]);
    appendFileSync(log(system), '{"ts":');
    run(system, ["rollup", "--drain"]);
    assert(readFileSync(log(system), "utf8").endsWith('{"ts":'));
    appendFileSync(
      log(system),
      '"2026-01-01T01:00:00Z","tool":"claude","session_id":"older","event_type":"tool_failure","metadata":{}}\n',
    );
    database(system, (db) =>
      db.exec("CREATE TRIGGER pause BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'pause'); END;"),
    );
    run(system, ["rollup", "--drain"], false);
    const claims = () => readdirSync(dir(system)).filter((name) => name.startsWith("events.jsonl.processing."));
    assert.equal(claims().length, 1);
    database(system, (db) => db.exec("DROP TRIGGER pause"));
    run(system, ["emit", "session_end", ...flags]);
    run(system, ["rollup", "--drain"]);
    run(system, ["rollup", "--drain"]);
    assert.equal(claims().length, 0);
    assert.equal(statSync(log(system)).size, 0);
    database(system, (db) => {
      assert.deepEqual(db.query("SELECT estimated_cost_usd FROM reporting_sessions").values(), [[1.25]]);
      assert.deepEqual(db.query("SELECT event_count,failure_count FROM sessions").values(), [[5, 2]]);
      assert.deepEqual(
        db.query("SELECT count,session_count FROM daily_rollup WHERE event_type='tool_failure'").values(),
        [[2, 1]],
      );
    });
  }
  compareRows();
  console.log("✓ legacy views and costs, partial drain, failed claim recovery with concurrent appends");
}

function checkPendingAppend() {
  const row = (id: string) =>
    `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", tool: "claude", session_id: id, event_type: "tool_attempt", metadata: {} })}\n`;
  for (const system of systems) {
    const other = system === "blood" ? "typescript" : "blood";
    const store = dir(system);
    const file = log(system);
    const claims = () => readdirSync(store).filter((name) => name.startsWith("events.jsonl.processing."));
    const writers = () => readdirSync(store).filter((name) => name.startsWith(".events-writer."));
    const ids = () => database(system, (db) => db.query("SELECT session_id FROM events ORDER BY id").values().flat());
    const cursor = () =>
      database(system, (db) =>
        db.query("SELECT byte_offset, checkpoint FROM ingestion_state WHERE file_path=?").get(file),
      );

    rmSync(store, { recursive: true });
    mkdirSync(store);
    writeFileSync(file, row("saved"));
    run(system, ["rollup"]);
    const saved = cursor();
    appendFileSync(file, row("pending"));
    const marker = join(store, `.events-writer.${process.pid}.held`);
    writeFileSync(marker, "", { flag: "wx" });
    const fd = openSync(file, "a");
    try {
      run(system, ["rollup", "--drain"]);
      assert.equal(claims().length, 1, `${system} must retain the open claim`);
      run(system, ["emit", "tool_attempt", "--session-id", "new"]);
      assert.deepEqual(writers(), [`.events-writer.${process.pid}.held`]);
      const deferred = JSON.parse(run(other, ["rollup", "--json"], true, "", store).stdout);
      assert.deepEqual(deferred, { ingestedEvents: 0, skippedLines: 0, nextOffset: Buffer.byteLength(row("saved")) });
      run(other, ["rollup", "--drain"], true, "", store);
      assert.equal(claims().length, 1);
      assert.deepEqual(cursor(), saved);
      assert.deepEqual(ids(), ["saved"]);
      appendFileSync(fd, row("late"));
    } finally {
      closeSync(fd);
      rmSync(marker);
    }

    const child = Bun.spawnSync([process.execPath, "-e", ""]);
    assert.equal(child.exitCode, 0);
    writeFileSync(join(store, `.events-writer.${child.pid}.dead`), "", { flag: "wx" });
    run(other, ["rollup"], true, "", store);
    assert.deepEqual(ids(), ["saved", "pending", "late", "new"]);
    assert.deepEqual(writers(), []);
    assert.deepEqual(claims(), []);
    run(system, ["rollup", "--drain"]);
    assert.deepEqual(ids(), ["saved", "pending", "late", "new"]);
    assert.deepEqual(claims(), []);
    assert.equal(statSync(file).size, 0);
    if (system === "blood") {
      const target = join(store, "linked-target");
      writeFileSync(target, "unchanged", { mode: 0o644 });
      const mode = statSync(target).mode;
      rmSync(file);
      symlinkSync(target, file);
      run(system, ["emit", "tool_attempt", "--session-id", "linked"], false);
      assert.equal(statSync(target).mode, mode);
      assert.equal(readFileSync(target, "utf8"), "unchanged");
      assert.deepEqual(writers(), []);
    }
  }
  console.log("✓ held append descriptors, cross-runtime drain retries and abandoned writer cleanup");
}

function checkCostRecovery() {
  const store = dir("blood");
  const queue = join(store, ".transcript_paths");
  const path = join(store, "assistant.jsonl");
  const entry = `older\t${path}\tclaude\n`;
  writeFileSync(path, '{"type":"assistant","message":{"usage":{"input_tokens":42}}}\n');
  // Simulate interruption between requeue and unlink. A new host on the same
  // transcript must survive recovery even when its session isn't in SQLite yet.
  writeFileSync(`${queue}.blood-processing`, entry);
  writeFileSync(queue, `${entry}older\t${path}\tpi\n`);
  for (let i = 0; i < 3; i++) run("blood", ["rollup", "--drain"]);
  assert.equal(readFileSync(queue, "utf8"), `${entry}older\t${path}\tpi\n`);
  database("blood", (db) => {
    assert.deepEqual(db.query("SELECT tool,input_tokens FROM sessions").values(), [["claude", 42]]);
  });
  console.log("✓ cost recovery retains one retry per host and transcript");
}

function checkDefaultStore() {
  const env = { HOME: root, PATH: process.env.PATH, AGENT_SMITH_BLOOD_BIN: binary };
  const plugin = resolve(import.meta.dir, "../opencode-plugin/src/lib/metrics.ts");
  const code = `import { emitMetric } from ${JSON.stringify(plugin)}; emitMetric("tool_attempt", { command: "echo hello" }, "session")`;
  for (const cmd of [
    [binary, "emit", "session_start"],
    [process.execPath, "-e", code],
  ]) {
    const result = Bun.spawnSync(cmd, { env, cwd: root });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }
  const path = join(root, ".config/agent-smith/events.jsonl");
  const rows = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].tool, "opencode");
  assert.equal(rows[1].metadata.command, "echo hello");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert(!existsSync(join(root, ".config/agent-smith-blood/events.jsonl")));
  console.log("✓ shared default storage and private OpenCode events");
}

function benchmark() {
  const { block, eventsPerMiB } = fixture();
  console.log("round,system,file_MiB,added_MiB,ms,peak_RSS_MiB");
  for (let round = 1; round <= 3; round++) {
    for (const system of round % 2 ? systems : [...systems].reverse()) {
      mkdirSync(dir(system));
      let total = 0;
      for (const added of [128, 8, 0]) {
        for (let i = 0; i < added; i++) appendFileSync(log(system), block);
        total += added;
        const { stdout, ms, rss } = run(system, ["rollup", "--json"]);
        assert.deepEqual(JSON.parse(stdout), {
          ingestedEvents: added * eventsPerMiB,
          skippedLines: added,
          nextOffset: total * MiB,
        });
        database(system, (db) => {
          for (const sql of [
            "count(*) FROM events",
            "sum(event_count) FROM sessions",
            "sum(count) FROM daily_rollup",
          ]) {
            assert.deepEqual(db.query(`SELECT ${sql}`).values(), [[total * eventsPerMiB]]);
          }
          assert.deepEqual(db.query("SELECT byte_offset FROM ingestion_state").values(), [[total * MiB]]);
        });
        console.log([round, system, total, added, ms.toFixed(2), rss.toFixed(2)].join(","));
      }
      rmSync(dir(system), { recursive: true });
    }
  }
}

try {
  if (process.argv[2] === "--log") replay(process.argv[3]);
  else if (process.argv[2] === "--bench") benchmark();
  else {
    checkIngestion();
    checkAggregates();
    checkIncrementalAggregates();
    checkRollback();
    checkReports();
    checkLogReplacement();
    checkMigrationAndDrain();
    checkCostRecovery();
    checkPendingAppend();
    checkDefaultStore();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
