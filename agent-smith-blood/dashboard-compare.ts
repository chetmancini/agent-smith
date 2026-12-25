// Cross-check each CLI against the same synthetic events in separate private directories.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "smith-dashboard-"));
const programs = {
  reference: [process.execPath, join(import.meta.dir, "../agent-smith-app/src/cli.ts")],
  blood: [join(root, "agent-smith")],
};
type Program = keyof typeof programs;
const dir = (program: Program) => join(root, program);
const log = (program: Program) => join(dir(program), "events.jsonl");

function run(program: Program, args: string[], success = true, color = false) {
  const result = Bun.spawnSync([...programs[program], ...args], {
    cwd: root,
    env: {
      HOME: root,
      PATH: process.env.PATH,
      METRICS_DIR: dir(program),
      ...(color ? { FORCE_COLOR: "1" } : { NO_COLOR: "1" }),
    },
  });
  assert.equal(result.exitCode === 0, success, result.stderr.toString());
  return result.stdout.toString().replaceAll(dir(program), "<metrics>");
}

function fixture() {
  const lines = [];
  const events = [
    "session_start",
    "tool_attempt",
    "command_failure",
    "tool_failure",
    "context_compression",
    "clarifying_question",
    "permission_request",
    "test_failure_loop",
    "permission_auto_denied",
    "session_stop",
  ];
  for (const tool of ["claude", "codex", "custom", "opencode", "pi", "grok", "gemini"]) {
    for (let i = 0; i < 4; i++) {
      for (const [hour, event_type] of events.entries()) {
        if (i === 3 && hour > 0) break;
        lines.push(
          JSON.stringify({
            ts: new Date(Date.UTC(2026, 3, 1 + i * 5, hour)).toISOString(),
            tool,
            event_type,
            session_id: `hidden-session-${i}`,
            metadata: {
              cwd: hour === 7 ? "/private/docs" : "/private/site",
              tool_name: "Bash",
              command: "echo hi",
              stop_reason: "normal",
              duration_seconds: 111,
              tool_use_id: "same-call",
              error: "</script><private>",
            },
          }),
        );
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

function setup(program: Program) {
  mkdirSync(dir(program));
  writeFileSync(log(program), fixture());
  run(program, ["rollup", "--json"]);
  const db = new Database(join(dir(program), "rollup.db"));
  try {
    db.exec(`
      CREATE TABLE recommendation_attempts(id INTEGER PRIMARY KEY, repo_root TEXT, tool TEXT,
        recorded_at TEXT, state TEXT, title TEXT, apply_summary TEXT, evaluation_summary TEXT, changed_files_json TEXT);
      CREATE TABLE recommendation_signals(attempt_id INTEGER PRIMARY KEY, signal TEXT, project TEXT);
      INSERT INTO recommendation_attempts VALUES
        (1,'/private/site','codex','2026-04-07T19:00:00.000Z','resolved','Fix','<private>',NULL,'["hidden.md"]'),
        (2,'/private/wow','zzz','2026-04-07T19:00:00.000Z','resolved','Fix','<private>',NULL,'["hidden.md"]'),
        (3,'/private/site','claude','2026-04-07T19:00:00.000Z','blocked','Edit','<private>',NULL,'[]');
      INSERT INTO recommendation_signals VALUES(1,'failures','site'),(2,'clarifications','wow');
      UPDATE sessions SET input_tokens=3, output_tokens=7, estimated_cost_usd=0.15;
    `);
  } finally {
    db.close();
  }
}

const snapshotScript = /<script id="snapshot" type="application\/json">(.*?)<\/script>/s;

function snapshot(text: string, html: boolean) {
  const payload = html ? text.match(snapshotScript)?.[1] : text;
  assert(payload);
  const value = JSON.parse(payload);
  delete value.generatedAt;
  return value;
}

try {
  // Exercise a relocated native binary with no sibling assets or source tree.
  copyFileSync(join(import.meta.dir, "agent-smith"), programs.blood[0]);
  setup("reference");
  setup("blood");
  for (const args of [
    ["report"],
    ["report", "--tool", "codex"],
    ["report", "--project", "docs"],
    ["report", "--limit", "3", "--project", "site"],
    ["report", "--tool", "empty"],
    ["dashboard"],
    ["dashboard", "--project", "docs"],
    ["dashboard", "--days", "3"],
    ["dashboard", "--days", "3650"],
    ["dashboard", "--tool", "codex", "--days", "10", "--include-details"],
    ["dashboard", "--project", "wow"],
    ["dashboard", "--project", "empty"],
  ]) {
    assert.equal(run("blood", args), run("reference", args), args.join(" "));
    for (const format of args[0] === "dashboard" ? ["json", "html"] : ["json"]) {
      const full = [...args, "--format", format];
      const actual = run("blood", full);
      const expected = run("reference", full);
      assert.deepEqual(snapshot(actual, format === "html"), snapshot(expected, format === "html"), full.join(" "));
      if (format === "html") {
        assert.equal(actual.replace(snapshotScript, ""), expected.replace(snapshotScript, ""), "offline assets");
        assert(!actual.includes("</script><private>"));
        assert(!actual.includes("hidden-session-"));
        assert(!actual.includes("hidden.md"));
      }
    }
  }
  // Upgraded databases may have attempts without the newer signal mapping.
  // Windows and POSIX paths that normalize to one project must retain every fix.
  const legacyProject = "O'Reilly";
  for (const program of ["reference", "blood"] as const) {
    const db = new Database(join(dir(program), "rollup.db"));
    try {
      db.exec("DROP TABLE recommendation_signals");
      db.query("UPDATE recommendation_attempts SET repo_root=?, title=? WHERE id IN (1,3)").run(
        `C:\\private\\${legacyProject}`,
        'Fix "quoted" </script> text',
      );
      db.query("UPDATE recommendation_attempts SET repo_root=? WHERE id=2").run(`/private/${legacyProject}`);
    } finally {
      db.close();
    }
  }
  const legacy = ["dashboard", "--format", "json", "--project", legacyProject, "--include-details"];
  const legacySnapshot = snapshot(run("blood", legacy), false);
  assert.deepEqual(legacySnapshot, snapshot(run("reference", legacy), false));
  assert.equal(legacySnapshot.fixes.length, 3);

  const output = join(root, "output.html");
  const save = ["dashboard", "--output", output];
  run("blood", save);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const html = readFileSync(output, "utf8");
  run("blood", save, false);
  assert.equal(readFileSync(output, "utf8"), html);
  assert(run("blood", ["dashboard"], true, true).includes("\x1b["));
  appendFileSync(
    log("blood"),
    `${JSON.stringify({
      tool: "codex",
      event_type: "tool_failure",
      ts: "2026-04-18T00:00:00Z",
      session_id: "unsafe",
      metadata: { error: "\x1b]0;hidden\x07danger\nline" },
    })}\n`,
  );
  for (const args of [["report"], ["dashboard", "--include-details"]]) {
    const plain = run("blood", args);
    assert(plain.includes("danger line"));
    assert(!plain.includes("\x1b"));
  }
  console.log("✓ matched 13 report and dashboard cases, including HTML snapshots, filters, fixes, usage and controls");
} finally {
  rmSync(root, { recursive: true, force: true });
}
