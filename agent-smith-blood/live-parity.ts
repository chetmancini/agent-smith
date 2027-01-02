// Run both command lines against disposable logs and simulated demo repositories.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "smith-live-parity-")));
const systems = {
  typescript: [process.execPath, resolve(import.meta.dir, "../agent-smith-app/src/cli.ts")],
  blood: [join(import.meta.dir, "agent-smith")],
};

async function watch(command: string[], metrics: string) {
  mkdirSync(metrics);
  const file = join(metrics, "events.jsonl");
  const event = (event_type: string, metadata = {}, tool = "pi") =>
    JSON.stringify({ ts: "2026-01-02T03:04:05.000Z", tool, session_id: "same", event_type, metadata });
  const started = event("session_start", { cwd: "/work/東京" });
  const attempt = event("tool_attempt", { command: "bun test" });
  const denied = event("permission_auto_denied");
  const stop = event("session_stop", { stop_reason: "done 🌿" });
  const bytes = Buffer.from(`${stop}\n`);
  const split = bytes.indexOf("🌿") + 1;
  writeFileSync(file, [started, attempt, "bad", denied, event("session_end", {}, "claude"), ""].join("\n"));
  appendFileSync(file, bytes.subarray(0, split));
  const child = Bun.spawn([...command, "watch", "--project", "東京", "--poll-ms", "10", "--tail", "2", "--json"], {
    cwd: root,
    env: { HOME: root, METRICS_DIR: metrics, PATH: process.env.PATH },
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();
  async function waitFor(lines: number) {
    for (let i = 0; i < 300; i++) {
      if (output.split("\n").length > lines) return;
      if (child.exitCode !== null) throw new Error(await new Response(child.stderr).text());
      await Bun.sleep(10);
    }
    assert.fail(`watch timed out waiting for ${lines} lines: ${output}`);
  }
  try {
    await waitFor(2);
    appendFileSync(file, bytes.subarray(split, -1));
    await Bun.sleep(60);
    assert.equal(output.split("\n").length, 3, "unterminated record was emitted");
    appendFileSync(file, "\n");
    await waitFor(3);
    writeFileSync(file, `${started}\n`);
    await waitFor(4);
    const actual = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      actual,
      [attempt, denied, stop, started].map((line) => JSON.parse(line)),
    );
    if (command === systems.blood) {
      // A drain can unlink the old log and replace it with a larger one
      // between polls. The last unread line belongs before the new file.
      appendFileSync(file, `${attempt}\n`);
      renameSync(file, `${file}.claimed`);
      unlinkSync(`${file}.claimed`);
      writeFileSync(file, `${denied}\n${stop}\n`);
      await waitFor(7);
      // Copy-truncate with a same-inode refill larger than the previous log.
      writeFileSync(file, `${started}\n${started}\n${attempt}\n`);
      await waitFor(10);
      const extra = output
        .trim()
        .split("\n")
        .slice(4)
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        extra,
        [attempt, denied, stop, started, started, attempt].map((line) => JSON.parse(line)),
      );
    }
    return actual;
  } finally {
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    await Promise.all([reading, child.exited]);
    clearTimeout(timer);
  }
}

async function lateUsage(url: string, metrics: string, runtime: string) {
  const signals = async () => {
    const response = await fetch(`${url}signals`, {
      headers: { "X-Smith-After": "3" },
      signal: AbortSignal.timeout(3000),
    });
    assert.deepEqual(await response.json(), []);
    assert.equal(response.headers.get("X-Smith-Revision"), "3");
    return response.headers.get("X-Smith-Snapshot");
  };
  const snapshot = async () => (await fetch(`${url}snapshot`, { signal: AbortSignal.timeout(3000) })).json();
  const before = await snapshot();
  const db = new Database(join(metrics, "rollup.db"));
  try {
    db.exec("UPDATE sessions SET input_tokens=3, output_tokens=7, estimated_cost_usd=0.15 WHERE tool='pi'");
    const version = db.query("PRAGMA data_version");
    const saved = version.get();
    let generation = await signals();
    for (let i = 0; i < 75 && (!generation || generation === before.generatedAt); i++) {
      await Bun.sleep(100);
      generation = await signals();
    }
    const after = await snapshot();
    assert.deepEqual(
      after.activity.find((row: { tool: string }) => row.tool === "pi").usage,
      { input: 3, output: 7, cost: 0.15 },
      `${runtime} missed late session cost`,
    );
    assert.equal(generation, after.generatedAt);
    assert.notEqual(generation, before.generatedAt);
    await Bun.sleep(5500);
    assert.equal(await signals(), generation);
    await Bun.sleep(750);
    assert.equal(await signals(), generation);
    assert.deepEqual(version.get(), saved, "database-only refresh wrote to the database");
  } finally {
    db.close();
  }
}

async function rotatedDashboard(runtime: keyof typeof systems, filtered: boolean) {
  const metrics = join(root, `${runtime}-rotated-${filtered}`);
  mkdirSync(metrics);
  const file = join(metrics, "events.jsonl");
  const env = { HOME: root, PATH: metrics, METRICS_DIR: metrics };
  const command = systems[runtime];
  const event = (tool: string, event_type: string, cwd?: string) =>
    `${JSON.stringify({
      ts: new Date().toISOString(),
      tool,
      session_id: "private-shared",
      event_type,
      metadata: { cwd, command: "private command" },
    })}\n`;
  writeFileSync(file, event("codex", "session_start", "/private/site") + event("pi", "session_start", "/private/docs"));
  const rollup = Bun.spawnSync([...command, "rollup"], { env, cwd: root });
  assert.equal(rollup.exitCode, 0, rollup.stderr.toString());
  renameSync(file, `${file}.old`);
  writeFileSync(
    file,
    event("codex", "tool_attempt") + event("pi", "tool_failure") + event("codex", "tool_failure", "/private/elsewhere"),
  );
  const scope = filtered ? ["--project", "site"] : [];
  const child = Bun.spawn([...command, "open", "--live", ...scope], {
    env,
    cwd: root,
    stdout: "pipe",
    stderr: "inherit",
  });
  const kill = setTimeout(() => child.kill("SIGKILL"), 25000);
  try {
    const { value } = await child.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
    assert(url, "missing loopback URL");
    const read = async () => {
      const res = await fetch(`${url}signals`, { signal: AbortSignal.timeout(3000) });
      assert.equal(res.status, 200);
      const body = await res.text();
      assert(!body.includes("private"));
      return JSON.parse(body).map((e: { agent: string; project: string; kind: string; id: number }) => [
        e.agent,
        e.project,
        e.kind,
        e.id,
      ]);
    };
    const expected = [["codex", "site", "tool_attempt", 1]];
    if (!filtered) expected.push(["pi", "docs", "tool_failure", 2], ["codex", "elsewhere", "tool_failure", 1]);
    assert.deepEqual(await read(), expected, `${runtime} lost the project of a rotated session start`);
    if (!filtered) await lateUsage(url, metrics, runtime);
    appendFileSync(file, event("pi", "session_stop") + event("codex", "session_stop"));
    if (!filtered) expected.push(["pi", "docs", "session_stop", 2]);
    expected.push(["codex", "site", "session_stop", 1]);
    for (let i = 0; i < 30 && (await read()).length < expected.length; i++) await Bun.sleep(100);
    assert.deepEqual(await read(), expected);
    if (!filtered) {
      const revision = async () => {
        const response = await fetch(`${url}signals`, { signal: AbortSignal.timeout(3000) });
        await response.text();
        return response.headers.get("X-Smith-Revision");
      };
      for (let i = 0; i < 70 && (await revision()) !== "5"; i++) await Bun.sleep(100);
      assert.equal(await revision(), "5");
    }
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    clearTimeout(kill);
  }
  assert.equal(child.exitCode, 0);
}

// Switch engines during a session without reseeding the native state. The shell
// writes the same hidden files a user will have on the first native invocation.
function hooks() {
  const metrics = join(root, "hook-metrics");
  const bin = join(root, "stub-bin");
  const fixture = join(root, "edited-file");
  mkdirSync(bin);
  mkdirSync(fixture);
  const file = join(fixture, "subject.py");
  writeFileSync(file, "");
  writeFileSync(join(fixture, "test_subject.py"), "");
  writeFileSync(join(bin, "pytest"), '#!/bin/sh\nprintf x >> "$HOME/ran"\nexit 1\n', { mode: 0o700 });
  function run(runtime: keyof typeof systems, name: string, payload: object, enabled = true, tool = "codex") {
    const result = Bun.spawnSync(["bash", resolve(import.meta.dir, "../hooks", `${name}.sh`)], {
      cwd: fixture,
      env: {
        HOME: root,
        PATH: `${bin}:${process.env.PATH}`,
        AGENT_SMITH_RUNTIME: runtime,
        AGENT_SMITH_BLOOD_BIN: systems.blood[0],
        AGENT_SMITH_TOOL: tool,
        AGENT_METRICS_ENABLED: enabled ? "1" : "0",
        METRICS_DIR: metrics,
      },
      stdin: Buffer.from(JSON.stringify(payload)),
      timeout: 30_000,
    });
    assert.equal(result.exitCode, 0, `${runtime} ${name}: ${result.signalCode ?? ""} ${result.stderr.toString()}`);
    return result.stdout.toString();
  }
  const edit = { tool_input: { file_path: file } };
  for (const runtime of ["typescript", "blood"] as const) {
    const reply = run(runtime, "vague-prompt", { prompt: "Make this better." }, false);
    assert.equal(JSON.parse(reply).hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(run(runtime, "stop-failure", { error_type: "rate_limit" }, false), /Rate limited/);
    run(runtime, "test-result", edit, false);
  }
  assert.equal(readFileSync(join(root, "ran"), "utf8"), "xx");
  assert(!existsSync(metrics), "disabled collection created metrics state");

  run("typescript", "session-start", { session_id: "old-session", cwd: fixture });
  const active = join(metrics, ".current_session_codex");
  const prior = readFileSync(active, "utf8");
  writeFileSync(join(metrics, `.session_start_ts_${prior}`), String(Math.floor(Date.now() / 1000) - 8));
  run("typescript", "test-result", edit);
  run("typescript", "test-result", edit);
  // An interrupted test has no verdict and must leave the two failures intact.
  writeFileSync(join(bin, "pytest"), "#!/bin/sh\nhead -c 1070000 /dev/zero\n", { mode: 0o700 });
  run("blood", "test-result", edit);
  writeFileSync(join(bin, "pytest"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  run("blood", "test-result", edit);
  writeFileSync(join(bin, "pytest"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  run("blood", "test-result", { ...edit, session_id: "old-session" }, true, "claude");
  run("blood", "test-result", edit);
  run("blood", "test-result", edit);
  run("blood", "session-stop", { stop_reason: "done" });
  run("blood", "session-start", { sessionId: "new-session", cwd: fixture });
  const next = readFileSync(active, "utf8");
  assert.notEqual(next, prior);
  run("typescript", "session-end", { reason: "exit" });
  const events = readFileSync(join(metrics, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row));
  assert.deepEqual(
    events.map((e) => [e.event_type, e.session_id]),
    [
      ["session_start", prior],
      ["test_failure_loop", prior],
      ["test_recovered", prior],
      ["session_stop", prior],
      ["session_start", next],
      ["session_end", next],
    ],
  );
  assert.equal(events[1].metadata.failure_count, 3);
  assert.equal(events[2].tool, "codex");
  assert.deepEqual(events[2].metadata, { failure_count: 3 });
  assert(events[3].metadata.duration_seconds >= 8);
}

function demo(command: string[], path: string) {
  const result = Bun.spawnSync([...command, "demo", "--demo-dir", path, "--no-watch", "--delay-ms", "0", "--json"], {
    cwd: root,
    env: { HOME: root, PATH: process.env.PATH, NO_COLOR: "1" },
    timeout: 30_000,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const data = JSON.parse(result.stdout.toString());
  assert.deepEqual(JSON.parse(readFileSync(data.artifacts.summary, "utf8")), data);
  for (const key of ["initialReport", "improveReport", "loopReport", "finalReport", "workingLog", "dashboard"]) {
    const file = realpathSync(data.artifacts[key]);
    assert(file.startsWith(`${path}/`));
    assert(statSync(file).size > 0);
  }
  assert.deepEqual(data.changedFiles.toSorted(), ["AGENTS.md", "README.md"]);
  assert.match(readFileSync(join(data.repoRoot, "README.md"), "utf8"), /make demo/);
  assert.equal(data.loopReport.iterations.length, 2);
  assert.equal(data.initialReport.totalSessions, 3);
  assert.equal(data.finalReport.totalSessions, 4);
  return data.loopReport.completedRecommendationIds.toSorted();
}

try {
  for (const filtered of [true, false]) {
    const results = await Promise.allSettled([
      rotatedDashboard("typescript", filtered),
      rotatedDashboard("blood", filtered),
    ]);
    for (const result of results) if (result.status === "rejected") console.error(result.reason);
    assert(results.every((result) => result.status === "fulfilled"));
  }
  console.log("✓ dashboard inherits per-host projects across restart after rotation, with and without filters");
  const ts = await watch(systems.typescript, join(root, "ts-watch"));
  const blood = await watch(systems.blood, join(root, "blood-watch"));
  assert.deepEqual(blood, ts);
  console.log("✓ watch filtered tail, inherited project, partial UTF-8, newline commit and truncation");
  hooks();
  console.log("✓ native rotation, shell/native session and counter continuity, telemetry kill switch");
  const expected = demo(systems.typescript, join(root, "ts-demo"));
  assert.deepEqual(demo(systems.blood, join(root, "blood-demo")), expected);
  console.log("✓ headless demos generated reports, dashboard, two resolved edits and four sessions");
} finally {
  rmSync(root, { recursive: true, force: true });
}
