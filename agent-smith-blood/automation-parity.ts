// Native executables only see a synthetic repository, preseeded schema and a deterministic mock host.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "smith-automation-")));
const recommendation = {
  id: "clarify",
  title: "Document validation",
  category: "prompt",
  priority: "high",
  signal: "failures",
  rationale: "Repeated failure",
  evidence: ["build error"],
  actions: [
    { type: "prompt_change", description: "Clarify", targetFiles: ["AGENTS.md"], safeToAutoApply: true },
    { type: "workflow_change", description: "Review", targetFiles: ["OTHER.md"], safeToAutoApply: false },
    { type: "prompt_change", description: "Changed", targetFiles: ["edited.md"], safeToAutoApply: false },
    { type: "prompt_change", description: "Link", targetFiles: ["linked/test.md"], safeToAutoApply: false },
    { type: "config_change", description: "Outside", targetFiles: ["../outside.md"], safeToAutoApply: true },
    {
      type: "prompt_change",
      description: "Recover",
      targetFiles: ["recover.md", "inaccessible.md"],
      safeToAutoApply: false,
    },
  ],
};

type Engine = "typescript" | "blood";
function exercise(system: Engine) {
  const other = system === "blood" ? "typescript" : "blood";
  const base = join(sandbox, system);
  const root = join(base, "repo");
  const metrics = join(base, "metrics");
  const schemas = join(base, ".config/agent-smith/schemas");
  const host = join(base, "mock");
  const env = {
    BUN: process.execPath,
    HOME: base,
    METRICS_DIR: metrics,
    AGENT_CLI: host,
    NO_COLOR: "1",
    PATH: "/usr/bin:/bin",
  };
  for (const path of [root, metrics, schemas, join(base, ".codex")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(schemas, "codex-config.schema.json"), '{"properties":{"model":{"description":"Model name"}}}');
  writeFileSync(join(base, ".codex/config.toml"), 'model = "custom-model"\napi_key = "do-not-share"\n');
  writeFileSync(
    host,
    `#!/bin/sh
set -eu
[ "$AGENT_SMITH_TOOL" = codex ]
[ "$AGENT_METRICS_ENABLED" = 0 ]
[ "$AUTO_ANALYZE_ENABLED" = 0 ]
[ "$PWD" = "$HOME/repo" ]
case "$*" in
  *do-not-share*) exit 91 ;;
  *"You are Agent Smith"*)
    [ "$5" = read-only ]
    echo analysis >> "$HOME/phases"
    echo '{"progress":true}'
    cat "$HOME/analysis.json"
    ;;
  *"You are applying"*)
    [ "$5" = workspace-write ]
    if [ -e "$HOME/block" ]; then
      echo blocked >> "$HOME/phases"
      exit 97
    fi
    if [ -e "$HOME/interrupt" ]; then
      case "$*" in
        *"recover.md"*) echo partial >> recover.md; ln -s "$HOME" inaccessible.md; exit 95 ;;
        *) exit 96 ;;
      esac
    fi
    case "$*" in
      *"AGENTS.md"*"OTHER.md"*|*"outside.md"*|*"linked/test.md"*|*"edited.md"*|*"recover.md"*) exit 92 ;;
      *"OTHER.md"*)
        # A second writer must see the committed claim while the host is still running.
        "$BUN" "$HOME/verify-claim.ts"
        file=OTHER.md ;;
      *"AGENTS.md"*) file=AGENTS.md ;;
      *) exit 93 ;;
    esac
    echo "apply $file" >> "$HOME/phases"
    echo "documented" >> "$file"
    echo '{"summary":"edited","changedFiles":["'"$file"'"],"validation":[{"command":"check","outcome":"passed","details":"ok"}],"followUps":[]}'
    ;;
  *"You are evaluating"*)
    [ "$5" = read-only ]
    echo evaluate >> "$HOME/phases"
    echo '{"summary":"verified","outcome":"resolved","rationale":"test","continueLoop":false,"nextFocus":"done"}'
    ;;
  *) exit 94 ;;
esac
`,
    { mode: 0o700 },
  );

  writeFileSync(
    join(base, "verify-claim.ts"),
    `
    import { Database } from "bun:sqlite";
    const db = new Database(process.env.METRICS_DIR + "/rollup.db");
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
    const claim = db.query("SELECT pid,status FROM review_claims JOIN review_queue ON id=review_id WHERE id=1").get();
    if (claim?.status !== "applying" || claim.pid <= 0) throw Error("approval not claimed");
    db.exec("ROLLBACK");
    db.close();
  `,
  );
  function respond(item: typeof recommendation) {
    writeFileSync(join(base, "analysis.json"), JSON.stringify({ summary: "Observations", recommendations: [item] }));
  }
  respond(recommendation);

  function run(args: string[], success = true, engine: Engine = system) {
    const cli =
      engine === "blood"
        ? [join(import.meta.dir, "agent-smith")]
        : [process.execPath, resolve(import.meta.dir, "../agent-smith-app/src/cli.ts")];
    const result = Bun.spawnSync([...cli, ...args, "--tool", "codex", "--format", "json"], { cwd: root, env });
    assert.equal(result.exitCode === 0, success, `${engine} ${args.join(" ")}: ${result.stderr.toString()}`);
    if (!success) return;
    return JSON.parse(result.stdout.toString().replaceAll(base, "<sandbox>"));
  }

  const empty = run(["loop"]);
  assert.equal(empty.stopReason, "no_sessions");
  const event = {
    tool: "codex",
    session_id: "a",
    ts: "2026-01-01T00:00:00Z",
    event_type: "tool_failure",
    metadata: { cwd: "/tmp/site", command: "make test" },
  };
  writeFileSync(join(metrics, "events.jsonl"), `${JSON.stringify(event)}\n`);
  const analysis = run(["improve", "--project", "site", "--include-settings"]);
  assert.equal(analysis.evidence.config.files[0].redactedConfig.api_key, "[REDACTED]");
  writeFileSync(join(root, "edited.md"), "original");
  const loop = run(["loop"]);
  assert.equal(loop.stopReason, "completed");
  assert.deepEqual(loop.review[0].reviewIds, [1, 2, 3, 4, 5]);
  const list = run(["review", "list"]);
  assert.equal(list[0].status, "pending");
  for (const item of list) delete item.createdAt;
  writeFileSync(join(root, "edited.md"), "user edit");
  symlinkSync(base, join(root, "linked"));
  for (const id of ["2", "3"]) {
    assert.equal(run(["review", "show", id]).status, "stale");
    run(["review", "approve", id], false);
  }
  run(["review", "approve", "4"], false);
  // Simulate an interrupted approval. A live owner's claim must never be taken over.
  const claim = new Database(join(metrics, "rollup.db"));
  try {
    claim.exec("UPDATE review_queue SET status='applying' WHERE id=5");
    claim.query("INSERT INTO review_claims VALUES(5,?,?)").run(hostname(), process.pid);
    run(["review", "recover", "5", "--inspected"], false);
    const child = Bun.spawnSync(["/bin/sh", "-c", "echo $$"]);
    assert.equal(child.exitCode, 0);
    claim.query("UPDATE review_claims SET pid=? WHERE review_id=5").run(Number(child.stdout.toString()));
    run(["review", "recover", "5"], false);
    assert.equal(run(["review", "recover", "5", "--inspected"]).status, "blocked");
  } finally {
    claim.close();
  }
  assert.equal(run(["review", "dismiss", "1"]).status, "dismissed");
  assert.deepEqual(
    run(["review"]).map((row: { id: number }) => row.id),
    [4, 3, 2],
  );
  assert.equal(run(["review", "reopen", "1"]).status, "pending");
  const approved = run(["review", "approve", "1"], true, other);
  assert.equal(approved.state, "resolved");
  run(["review", "approve", "1"], false);
  assert.equal(
    readFileSync(join(base, "phases"), "utf8"),
    "analysis\nanalysis\napply AGENTS.md\nevaluate\napply OTHER.md\nevaluate\n",
  );
  // A nonzero host exit after a real edit must be persisted and never silently retried.
  writeFileSync(join(base, "interrupt"), "");
  assert.equal(run(["review", "reopen", "5"]).status, "pending");
  run(["review", "approve", "5"], false);
  assert.equal(run(["review", "show", "5"]).status, "blocked");
  run(["review", "reopen", "5"], false);
  // Switch engines on the same database. A lexical alias is part of the TypeScript
  // scope key, even when it resolves to the same physical checkout.
  const alias = join(base, "repo-alias");
  symlinkSync(root, alias);
  const scope = ["--repo-root", alias];
  const deferred = {
    ...recommendation.actions[2],
    targetFiles: [join(alias, "Zebra.md"), "./alpha.md"],
  };
  const mixed = {
    ...recommendation,
    id: "  Mixed  case ",
    actions: [
      { ...recommendation.actions[0], targetFiles: ["Z-test.md"] },
      { ...recommendation.actions[0], targetFiles: ["a_test.md"] },
      deferred,
    ],
  };
  respond(mixed);
  writeFileSync(join(base, "block"), "");
  run(["loop", ...scope], false);
  const [pending] = run(["review", ...scope], true, other);
  assert.equal(pending.status, "pending");
  assert.equal(pending.reason, undefined);
  const id = String(pending.id);
  assert.equal(run(["review", "dismiss", id, ...scope], true, other).status, "dismissed");
  mixed.actions.reverse();
  deferred.targetFiles = ["alpha.md", "Zebra.md"];
  respond(mixed);
  const resumed = run(["loop", ...scope], true, other);
  assert.deepEqual(resumed.review, []);
  assert.equal(resumed.stopReason, "no_auto_applicable_recommendations");
  assert.equal(run(["review", "show", id, ...scope]).status, "dismissed");
  assert.equal(run(["review", "reopen", id, ...scope]).status, "pending");
  writeFileSync(join(root, "Zebra.md"), "changed after review");
  assert.equal(run(["review", "show", id, ...scope], true, other).status, "stale");
  run(["review", "approve", id, ...scope], false, other);
  assert.equal(readFileSync(join(base, "phases"), "utf8").match(/^blocked$/gm)?.length, 1);
  const db = new Database(join(metrics, "rollup.db"), { readonly: true });
  try {
    assert.deepEqual(
      db.query("SELECT last_state,total_attempts FROM recommendation_history WHERE repo_root=?").values(alias),
      [["blocked", 1]],
    );
    assert.deepEqual(db.query("SELECT status,superseded FROM review_queue WHERE repo_root=?").values(alias), [
      ["pending", 0],
    ]);
    const history = db
      .query(
        "SELECT fingerprint,last_state,total_attempts,resolved_count,target_files_json FROM recommendation_history ORDER BY fingerprint",
      )
      .all();
    const signals = db.query("SELECT * FROM recommendation_signals ORDER BY attempt_id").all();
    assert.equal(signals.length, 3);
    assert.deepEqual(
      db
        .query(
          "SELECT changed_files_json FROM recommendation_attempts WHERE state='blocked' AND recommendation_id='clarify'",
        )
        .values(),
      [['["recover.md"]']],
    );
    assert.deepEqual(db.query("SELECT * FROM review_claims").all(), []);
    // The two runtimes can collate accented and ASCII filenames differently.
    // Neither direction of a handoff may cause a second attempt.
    respond({
      ...recommendation,
      id: "unicode",
      actions: ["é-test.md", "z_test.md"].map((name) => ({ ...recommendation.actions[0], targetFiles: [name] })),
    });
    run(["loop", ...scope], false);
    assert.equal(run(["loop", ...scope], true, other).stopReason, "no_auto_applicable_recommendations");
    assert.equal(readFileSync(join(base, "phases"), "utf8").match(/^blocked$/gm)?.length, 2);
    // A recommendation without actions can be reviewed and reopened, never approved.
    respond({ ...recommendation, id: "manual", actions: [] });
    const [manual] = run(["loop", ...scope]).review;
    assert.deepEqual(manual.actions, []);
    assert.equal(manual.reviewIds.length, 1);
    const manualId = String(manual.reviewIds[0]);
    assert.equal(run(["review", "dismiss", manualId, ...scope], true, other).status, "dismissed");
    assert.deepEqual(run(["loop", ...scope]).review, []);
    const reopened = run(["review", "reopen", manualId, ...scope], true, other);
    assert.equal(reopened.status, "pending");
    assert.match(reopened.reason, /manual review/);
    run(["review", "approve", manualId, ...scope], false);
    return { empty, analysis, loop, list, approved, history, signals, manual };
  } finally {
    db.close();
  }
}

try {
  const expected = exercise("typescript");
  assert.deepEqual(exercise("blood"), expected);
  console.log(
    "Automation parity passed for evidence, settings redaction, apply, evaluation, claims and bidirectional history handoff.",
  );
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
