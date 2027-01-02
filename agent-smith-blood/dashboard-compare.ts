// Cross-check each CLI against the same synthetic events in separate private directories.
import { Database } from "bun:sqlite";
import { createHistory } from "../agent-smith-app/src/lib/dashboard/history";
import { analyzeIncidents } from "../agent-smith-app/src/lib/dashboard/incidents";
import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
  for (const tool of ["claude", "codex", "custom", "opencode", "pi", "grok", "gemini", "antigravity"]) {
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
  // A retry arrives inside the window for a call already counted on day one.
  for (const event_type of ["tool_failure", "tool_attempt"]) {
    lines.push(
      JSON.stringify({
        ts: "2026-04-16T01:00:00.000Z",
        tool: "codex",
        event_type,
        session_id: "hidden-session-0",
        metadata: { cwd: "/private/site", tool_name: "Edit", tool_use_id: "same-call" },
      }),
    );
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

async function checkLive(program: Program) {
  const folder = join(root, `live-${program}`);
  mkdirSync(folder);
  const file = join(folder, "events.jsonl");
  const event = (kind: string, tool = "codex", project = "site", ts = new Date().toISOString()) =>
    JSON.stringify({
      ts,
      tool,
      session_id: "private-session",
      event_type: kind,
      metadata: { cwd: `/private/${project}`, tool_name: "Edit", command: "private command", prompt: "private prompt" },
    });
  writeFileSync(
    file,
    `${[
      // Shift the public session number without allocating a channel in the live window.
      event("tool_attempt", "codex", "site", "2019-12-31T00:00:00Z").replace("private-session", "private-older"),
      event("session_start", "claude"),
      event("session_start", "codex", "other"),
      event("session_start"),
      // Old events appended out of order must not evict recent matches from the bounded replay.
      ...Array(2048).fill(event("session_start", "codex", "site", "2020-01-01T00:00:00Z")),
    ].join("\n")}\n`,
  );
  const child = Bun.spawn(
    [...programs[program], "open", "--live", "--tool", "codex", "--project", "site", "--days", "2"],
    {
      env: { HOME: root, PATH: folder, METRICS_DIR: folder },
      cwd: root,
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const kill = setTimeout(() => child.kill("SIGKILL"), 25000);
  try {
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    const url = new TextDecoder().decode(value).match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
    assert(url, "missing loopback URL");
    const request = (path = "", headers: Record<string, string> = {}) =>
      fetch(url + path, { headers, signal: AbortSignal.timeout(3000) });
    const page = await request();
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert(html.includes("Agent monitor") && html.includes("connect-src 'self'") && !html.includes("private-session"));
    assert.equal((await request("../signals")).status, 404);
    assert.equal((await request("signals", { Origin: "https://example.org" })).status, 403);
    const read = async (after: number) => {
      const res = await request("signals", { "X-Smith-After": String(after) });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert(!text.includes("private"));
      return JSON.parse(text);
    };
    const initial = await read(0);
    assert.equal(initial.length, 1);
    assert.equal(initial[0].agent, "codex");
    assert.equal(initial[0].project, "site");
    const initialHealth = await (await request("health")).json();
    assert.equal(initialHealth.length, 1);
    assert.equal(initialHealth[0].lastCall, null, "old calls must stay outside the dashboard window");
    assert.equal(initialHealth[0].observed, 1);
    appendFileSync(file, event("tool_attempt"));
    await Bun.sleep(650);
    assert.deepEqual(await read(1), []);
    appendFileSync(file, `\n${event("session_stop")}\n`);
    for (let i = 0; i < 30 && (await read(1)).length < 2; i++) await Bun.sleep(100);
    const changes = await read(1);
    assert.deepEqual(
      changes.map((e: { kind: string }) => e.kind),
      ["tool_attempt", "session_stop"],
    );
    assert.equal(changes[0].id, initial[0].id);
    assert.equal(changes[0].operation, "Edit");
    assert.deepEqual(await read(3), []);
    assert.equal((await request("../snapshot")).status, 404);
    assert.equal((await request("snapshot", { Origin: "https://example.org" })).status, 403);
    for (let i = 0; i < 70; i++) {
      const response = await request("signals");
      assert(response.headers.get("X-Smith-Instance"));
      if (response.headers.get("X-Smith-Revision") === "3") break;
      await Bun.sleep(100);
    }
    const snapshotText = await (await request("snapshot")).text();
    assert(!snapshotText.includes("private"));
    const fresh = JSON.parse(snapshotText);
    assert.deepEqual(fresh.scope, { tool: "codex", project: "site", days: 2 });
    assert(html.includes("Telemetry health"));
    assert.equal((await request("health", { Origin: "https://example.org" })).status, 403);
    assert.equal((await request("../health")).status, 404);
    const health = await request("health");
    assert.equal(health.headers.get("cache-control"), "no-store");
    const rows = await health.json();
    assert.deepEqual(rows, [
      {
        tool: "codex",
        registration: "skip",
        lastEvent: fresh.activity[0].at,
        lastCall: new Date(changes[0].at).toISOString(),
        observed: 2,
        supported: 7,
      },
    ]);
    assert.equal(fresh.activity.length, 1);
    assert.equal(fresh.activity[0].calls, 1);
    assert.equal(fresh.activity[0].events, 3);
    assert.notEqual(fresh.activity[0].id, initial[0].id);
    assert(!fresh.replay, "live polls should not transfer every session");
    const headers = { "X-Smith-Snapshot": fresh.generatedAt, "X-Smith-Session": String(fresh.activity[0].id) };
    assert.equal((await request("../replay", headers)).status, 404);
    assert.equal((await request("replay", { ...headers, Origin: "https://example.org" })).status, 403);
    assert.equal((await request("replay", { ...headers, "X-Smith-Snapshot": "stale" })).status, 409);
    assert.equal((await request("replay", { ...headers, "X-Smith-Session": "999" })).status, 404);
    const archive = { "X-Smith-Snapshot": fresh.generatedAt, "X-Smith-Sessions": String(fresh.activity[0].id) };
    assert.equal((await request("incidents", { ...archive, Origin: "https://example.org" })).status, 403);
    assert.equal((await request("incidents", { ...archive, "X-Smith-Snapshot": "stale" })).status, 409);
    for (const key of ["0", "01", "1,999", Array(17).fill(archive["X-Smith-Sessions"]).join(",")]) {
      assert.equal((await request("incidents", { ...archive, "X-Smith-Sessions": key })).status, 404);
    }
    const historicalResponse = await request("incidents", archive);
    const tag = historicalResponse.headers.get("ETag");
    assert(tag);
    const beforeHistory = await historicalResponse.text();
    assert.equal((await request("incidents", { ...archive, "If-None-Match": tag })).status, 304);
    assert(!beforeHistory.includes("private"));
    assert.deepEqual(
      JSON.parse(beforeHistory)[0].map((event: { seq: number; kind: string }) => [event.seq, event.kind]),
      [
        [1, "session_start"],
        [2, "tool_attempt"],
        [3, "session_stop"],
      ],
    );
    const tape = await (await request("replay", headers)).text();
    assert(!tape.includes("private") && !tape.includes("2020-01"));
    const steps = JSON.parse(tape);
    assert.deepEqual(
      steps.map((step: string[]) => step[2]),
      ["session_start", "tool_attempt", "session_stop"],
    );
    const channel = {
      "X-Smith-Channel": String(initial[0].id),
      "X-Smith-Instance": (await request("signals")).headers.get("X-Smith-Instance") ?? "",
    };
    const recording = await request("replay", channel);
    assert.equal(recording.headers.get("X-Smith-Revision"), "3");
    assert.deepEqual(await recording.json(), steps);
    assert.equal((await request("replay", { ...channel, "X-Smith-Instance": "stale" })).status, 409);

    const offline = Bun.spawnSync(
      [...programs[program], "dashboard", "--format", "html", "--tool", "codex", "--project", "site", "--days", "2"],
      { env: { HOME: root, PATH: folder, METRICS_DIR: folder }, cwd: root },
    );
    assert.equal(offline.exitCode, 0, offline.stderr.toString());
    const { replay, ...expected } = snapshot(offline.stdout.toString(), true);
    assert.deepEqual(snapshot(snapshotText, false), expected);
    assert.deepEqual(steps, replay[fresh.activity[0].id]);

    // Another writer can commit between snapshot publication and a replay click.
    const db = new Database(join(folder, "rollup.db"));
    try {
      db.query("INSERT INTO events(ts,tool,session_id,event_type,metadata,project) VALUES(?,?,?,?,?,?)").run(
        new Date().toISOString(),
        "codex",
        "private-session",
        "tool_failure",
        "{}",
        "site",
      );
    } finally {
      db.close();
    }
    assert.deepEqual(await (await request("replay", headers)).json(), steps);
    assert.deepEqual(await (await request("replay", channel)).json(), steps);
    assert.equal(await (await request("incidents", archive)).text(), beforeHistory);
    const signal = (kind: string, fields: Record<string, string | number>) => {
      const hit = JSON.parse(event(kind));
      return JSON.stringify({ ...hit, metadata: { ...hit.metadata, ...fields } });
    };
    const failure = { command: "private failed", tool_use_id: "private-call", error: "private error", exit_code: 1 };
    const evidence = [
      signal("tool_failure", failure),
      signal("command_failure", failure),
      signal("tool_failure", { ...failure, tool_use_id: "private-retry" }),
      signal("tool_attempt", { retry_of: "private-retry", command: "" }),
      signal("tool_success", { retry_of: "private-retry", command: "" }),
      signal("tool_failure", {
        ...failure,
        command: "private other",
        error: "private different",
        tool_use_id: "private-third",
      }),
    ];
    appendFileSync(file, `${evidence.join("\n")}\n`);
    for (let i = 0; i < 30 && (await read(3)).length < evidence.length; i++) await Bun.sleep(100);
    const hits = await read(3);
    assert.deepEqual(
      hits.map(({ call, target, signature }: { call: number; target: number; signature: number }) => [
        call,
        target,
        signature,
      ]),
      [
        [4, 4, 4],
        [4, 4, 4],
        [6, 4, 4],
        [6, 0, 0],
        [6, 0, 0],
        [9, 9, 9],
      ],
    );
    for (let i = 0; i < 70; i++) {
      if ((await request("signals")).headers.get("X-Smith-Revision") === "9") break;
      await Bun.sleep(100);
    }
    const updated = await (await request("snapshot")).json();
    const historical = await (
      await request("incidents", {
        "X-Smith-Snapshot": updated.generatedAt,
        "X-Smith-Sessions": String(updated.activity[0].id),
      })
    ).text();
    assert(!historical.includes("private"));
    const outcomes = createHistory(analyzeIncidents).collect(JSON.parse(historical)[0], "", "site");
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].reason, "2 identical Edit failures");
    assert.equal(outcomes[0].retries, 1);
    assert(outcomes[0].resolvedAt);
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    clearTimeout(kill);
  }
  assert.equal(child.exitCode, 0, `${program} failed to shut down cleanly`);
}

async function checkFilteredRuns(program: Program) {
  const folder = join(root, `runs-${program}`);
  mkdirSync(folder);
  const file = join(folder, "events.jsonl");
  // Keep all rows in one UTC day, even when the test runs at midnight.
  const start = Math.floor(Date.now() / 60000) * 60000 - 60000;
  const event = (kind: string, offset: number, project = "site", tool = "codex", session = "private-session") =>
    JSON.stringify({
      ts: new Date(start + offset).toISOString(),
      tool,
      session_id: session,
      event_type: kind,
      metadata: { cwd: `/private/${project}`, tool_name: project === "site" ? "Edit" : "privateOperation" },
    });
  writeFileSync(
    file,
    [
      event("test_failure_loop", 0),
      event("session_stop", 0, "hidden"),
      event("session_start", 0, "hidden"),
      event("file_edited", 0),
      event("test_recovered", 0),
      event("test_failure_loop", 1000),
      event("session_end", 1500, "hidden", "pi"),
      event("session_end", 1500, "hidden", "codex", "private-other"),
      event("test_recovered", 3000),
      "",
    ].join("\n"),
  );
  const child = Bun.spawn([...programs[program], "open", "--live", "--project", "site", "--days", "2"], {
    env: { HOME: root, PATH: folder, METRICS_DIR: folder },
    cwd: root,
    stdout: "pipe",
    stderr: "inherit",
  });
  const kill = setTimeout(() => child.kill("SIGKILL"), 20000);
  try {
    const { value } = await child.stdout.getReader().read();
    const url = new TextDecoder().decode(value).match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
    assert(url);
    const request = (path: string, headers: Record<string, string> = {}) =>
      fetch(url + path, { headers, signal: AbortSignal.timeout(3000) });
    const snapshot = await (await request("snapshot")).json();
    assert.equal(snapshot.activity.length, 1);
    assert.equal(snapshot.activity[0].events, 5);
    const id = String(snapshot.activity[0].id);
    const inspect = async (generated: string, tag?: string) => {
      const headers = {
        "X-Smith-Snapshot": generated,
        "X-Smith-Sessions": id,
        ...(tag ? { "If-None-Match": tag } : {}),
      };
      const response = await request("incidents", headers);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert(!text.includes("hidden") && !text.includes("private") && !text.includes(String(start + 2000)));
      const [hits] = JSON.parse(text);
      const rows = createHistory(analyzeIncidents).collect(hits, "", "site");
      assert.deepEqual(
        rows.map((row) => [row.trigger.seq, row.resolvedAt]),
        [
          [1, undefined],
          [4, tag ? undefined : start + 3000],
        ],
        program,
      );
      const tape = await (await request("replay", { "X-Smith-Snapshot": generated, "X-Smith-Session": id })).json();
      assert.deepEqual(
        tape.map((step: string[]) => step[2]),
        ["test_failure_loop", "file_edited", "test_recovered", "test_failure_loop", "test_recovered"],
      );
      assert.deepEqual(
        hits.map((hit: { seq: number }) => hit.seq),
        [1, 3, 4, 5],
      );
      return response.headers.get("ETag");
    };
    const tag = await inspect(snapshot.generatedAt);
    assert(tag);
    // Wake both monitors without changing the visible tape for this session.
    appendFileSync(file, `${event("session_end", 2000, "hidden")}\n${event("tool_attempt", 4000, "site", "pi")}\n`);
    for (let i = 0; i < 90; i++) {
      await request("signals");
      const fresh = await (await request("snapshot")).json();
      if (fresh.activity.length === 2) {
        assert.notEqual(await inspect(fresh.generatedAt, tag), tag);
        return;
      }
      await Bun.sleep(100);
    }
    assert.fail("filtered history failed to refresh");
  } finally {
    child.kill("SIGTERM");
    await child.exited;
    clearTimeout(kill);
  }
}

async function checkService() {
  const folder = join(root, "service & test");
  mkdirSync(folder);
  const env = { HOME: root, METRICS_DIR: folder, PATH: folder };
  const start = async (...args: string[]) => {
    const child = Bun.spawn([...programs.blood, "up", ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0, await new Response(child.stderr).text());
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
    assert(url);
    return url;
  };
  const stop = (...args: string[]) => {
    const child = Bun.spawnSync([...programs.blood, "down", ...args], { cwd: root, env });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  };
  const event = (
    seconds: number,
    event_type: string,
    metadata: Record<string, string> = {},
    session_id = "private-run",
  ) =>
    JSON.stringify({
      ts: new Date(Date.now() - 86400000 + seconds * 1000).toISOString(),
      tool: "opencode",
      session_id,
      event_type,
      metadata,
    });
  const fail = (id: string) => ({
    command: "private command",
    tool_name: "bash",
    error: "private error",
    tool_use_id: id,
  });
  const archived = [
    event(0, "session_start"),
    event(1, "tool_failure", fail("private-first")),
    event(1, "command_failure", fail("private-first")),
    event(2, "file_edited"),
    event(3, "tool_failure", fail("private-second")),
    event(4, "tool_attempt", { tool_name: "bash", retry_of: "private-second" }),
    event(10, "tool_success", { tool_name: "bash", retry_of: "private-second" }),
    event(12, "session_stop"),
    ...Array(2050).fill(event(300, "file_edited", {}, "private-noise")),
  ];
  writeFileSync(join(folder, "events.jsonl"), `${archived.join("\n")}\n`);
  async function checkArchive(url: string) {
    const live = await (await fetch(`${url}signals`)).json();
    assert(!live.some((e: { kind: string }) => e.kind === "tool_failure"));
    const report = await (await fetch(`${url}snapshot`)).json();
    const id = report.issues[0].id;
    const headers = { "X-Smith-Snapshot": report.generatedAt, "X-Smith-Sessions": String(id) };
    const evidence = await (await fetch(`${url}incidents`, { headers })).text();
    assert(!evidence.includes("private"));
    const history = createHistory(analyzeIncidents);
    const outcomes = history.collect(JSON.parse(evidence)[0], "", "");
    const { ranked } = history.patterns(outcomes, report.activity);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].affected, 1);
    assert.equal(ranked[0].total, 2);
    assert.equal(ranked[0].recovered, 1);
    assert.equal(ranked[0].items[0].trigger.seq, 4);
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].reason, "2 identical bash failures");
    assert.equal(outcomes[0].retries, 1);
    assert(outcomes[0].resolvedAt);
    const tape = await (await fetch(`${url}replay`, { headers: { ...headers, "X-Smith-Session": String(id) } })).json();
    assert.equal(outcomes[0].trigger.seq, 4);
    assert.equal(Date.parse(tape[outcomes[0].trigger.seq - 1][0]), outcomes[0].trigger.at);
    return outcomes;
  }
  const launch = join(folder, process.platform === "darwin" ? "open" : "xdg-open");
  const opened = join(folder, "opened");
  writeFileSync(launch, '#!/bin/sh\nprintf "%s" "$1" > "$METRICS_DIR/opened"\n', { mode: 0o700 });
  try {
    const [url, second] = await Promise.all([start("--no-open"), start("--no-open")]);
    assert.equal(url, second);
    assert.equal(statSync(join(folder, ".dashboard-address")).mode & 0o777, 0o600);
    assert(!readdirSync(folder).includes("opened"));
    const instance = async () => (await fetch(`${url}signals`)).headers.get("X-Smith-Instance");
    const first = await instance();
    assert(first);
    assert.equal(await start(), url);
    assert.equal(readFileSync(opened, "utf8"), url);
    assert.equal(await instance(), first);
    const original = await checkArchive(url);
    assert.equal((await fetch(`${url}down`, { method: "POST" })).status, 403);
    stop();
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1500) }));
    stop();
    // Simulate an unclean exit that left the readiness marker behind.
    writeFileSync(join(folder, ".dashboard-ready"), "");
    assert.equal(await start("--no-open"), url);
    assert.notEqual(await instance(), first);
    assert.deepEqual(await checkArchive(url), original);
    if (process.platform === "darwin") {
      const plist = join(root, "Library/LaunchAgents/com.chetmancini.agent-smith.dashboard.plist");
      for (let i = 0; i < 2; i++) assert.equal(await start("--login", "--no-open"), url);
      const parsed = Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", plist]);
      assert.equal(parsed.exitCode, 0, parsed.stderr.toString());
      const job = JSON.parse(parsed.stdout.toString());
      assert.equal(job.EnvironmentVariables.METRICS_DIR, folder);
      assert.equal(job.RunAtLoad, true);
      assert.deepEqual(job.ProgramArguments.slice(1), ["up", "--foreground"]);
      stop("--login");
      assert(!readdirSync(dirname(plist)).includes("com.chetmancini.agent-smith.dashboard.plist"));
    }
  } finally {
    stop();
  }
  console.log("✓ native up, concurrent reuse, private stable URL, browser launch, restart and down");
}

async function checkNotifications() {
  const folder = join(root, "notification test");
  mkdirSync(folder);
  const env = { HOME: root, PATH: folder, METRICS_DIR: folder };
  const helper = join(folder, process.platform === "darwin" ? "osascript" : "notify-send");
  const alerts = join(folder, "alerts");
  const file = join(folder, "events.jsonl");
  const cli = (args: string[], ok = true) => {
    const result = Bun.spawnSync([...programs.blood, ...args], { cwd: root, env, timeout: 10000 });
    assert.equal(result.exitCode === 0, ok, result.stderr.toString());
    return result.stdout.toString();
  };
  const up = (...flags: string[]) => cli(["up", "--no-open", ...flags]);
  const emit = (event_type: string, session_id: string) =>
    appendFileSync(
      file,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        tool: "opencode",
        session_id,
        event_type,
        metadata: {
          cwd: "/private/site",
          error: "Rate limit exceeded for private account",
          command: "private command",
        },
      })}\n`,
    );
  const read = () => (readdirSync(folder).includes("alerts") ? readFileSync(alerts, "utf8") : "");
  cli(["up", "--notify", "--no-open"], false);
  cli(["up", "--notify", "--no-notify"], false);
  cli(["down", "--notify"], false);
  writeFileSync(helper, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$METRICS_DIR/alerts"\nexec /bin/sleep 30\n', {
    mode: 0o700,
  });
  try {
    const output = up();
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
    assert(url);
    emit("session_error", "private-before");
    await Bun.sleep(800);
    assert.equal(read(), "");
    assert(up("--notify").includes(url));
    assert.equal(statSync(join(folder, ".dashboard-notify")).mode & 0o777, 0o600);
    emit("session_error", "private-run");
    emit("session_stop", "private-run");
    for (let i = 0; i < 40 && !read(); i++) await Bun.sleep(100);
    const first = read();
    assert(first.includes("OpenCode · site\nSession error · Rate limit reached. Wait before retrying."));
    assert(!first.includes("private") && !first.includes("/site") && !first.includes(url));
    // The child is still running. Serving a request or stopping must not wait for it.
    assert.equal((await fetch(`${url}signals`, { signal: AbortSignal.timeout(2000) })).status, 200);
    cli(["down"]);
    assert(up().includes("Desktop notifications enabled"));
    await Bun.sleep(900);
    assert.equal(read(), first, "startup must not alert on the tail");
    emit("stop_failure", "private-stop");
    for (let i = 0; i < 40 && read() === first; i++) await Bun.sleep(100);
    assert(read().includes("Stop failure"));
    assert(up("--no-notify").includes(url));
    const last = read();
    emit("session_error", "private-disabled");
    await Bun.sleep(1000);
    assert.equal(read(), last);
    assert(!readdirSync(folder).includes(".dashboard-notify"));
  } finally {
    cli(["down"]);
  }
  console.log("✓ opt-in desktop alerts without a browser, private arguments, slow helper, restart and opt-out");
}

function checkOpen() {
  const launcher = process.platform === "darwin" ? "open" : "xdg-open";
  const temp = join(root, "private & temporary");
  const launched = join(root, "launched");
  mkdirSync(temp);
  // No system PATH in this test, including for help, invalid flags and missing launchers.
  writeFileSync(
    join(root, launcher),
    `#!/bin/sh
test "$#" -eq 1 && test -s "$1" || exit 9
printf '%s' "$1" > "$LAUNCH_LOG"
echo ignored
echo ignored >&2
exit "$LAUNCH_STATUS"
`,
    { mode: 0o700 },
  );
  function invoke(program: Program, args: string[], status = 0) {
    return Bun.spawnSync([...programs[program], "open", ...args], {
      cwd: root,
      env: {
        HOME: root,
        PATH: status === -1 ? temp : root,
        TMPDIR: temp,
        METRICS_DIR: dir(program),
        LAUNCH_LOG: launched,
        LAUNCH_STATUS: String(status),
      },
    });
  }

  for (const flag of ["-h", "--help"]) {
    const help = invoke("blood", [flag]);
    assert.equal(help.exitCode, 0);
    assert.equal(help.stdout.toString(), invoke("reference", [flag]).stdout.toString());
    assert.match(help.stdout.toString(), /default browser/);
  }
  for (const args of [
    ["--output", "file"],
    ["--format", "html"],
    ["--limit", "1"],
    ["--days", "0"],
    ["--days", "36501"],
    ["--project"],
  ]) {
    for (const program of ["reference", "blood"] as const) {
      const result = invoke(program, args);
      assert.equal(result.exitCode, 1);
      assert(result.stderr.toString().includes(args[0]));
    }
  }
  assert.deepEqual(readdirSync(temp), []);
  const filters = ["--tool", "codex", "--project", "site", "--days", "10", "--include-details"];
  function checkLauncher(program: Program) {
    assert(run(program, ["--help"]).includes("agent-smith open"));
    const opened = invoke(program, filters);
    assert.equal(opened.exitCode, 0, opened.stderr.toString());
    const file = readFileSync(launched, "utf8");
    assert.equal(dirname(file), temp);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(opened.stdout.toString(), `Opened dashboard: ${file}\n`);
    assert.equal(opened.stderr.toString(), "");
    const html = readFileSync(file, "utf8");
    const data = snapshot(html, true);
    assert.deepEqual(data.scope, { tool: "codex", project: "site", days: 10 });
    const clipped = data.activity.find((row: { id: number }) => row.id === 1);
    assert.equal(clipped.clipped, true);
    assert.equal(clipped.events, 2);
    assert.equal(clipped.issues, 0);
    assert.equal(clipped.usage, undefined);
    assert.deepEqual(data.replay["1"], [["2026-04-16T01:00:00.000Z", "site", "tool_attempt", "Edit"]]);
    assert(data.issues.some((issue: { detail?: string }) => issue.detail === "</script><private>"));
    assert(!html.includes("</script><private>"));
    const failed = invoke(program, [], 3);
    const fallback = readFileSync(launched, "utf8");
    assert.notEqual(fallback, file);
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.stdout.toString(), "");
    assert.equal(
      failed.stderr.toString(),
      `Could not open the dashboard with ${launcher} (exit 3). Open this file in your browser.\n${fallback}\n`,
    );
    assert.equal(readFileSync(file, "utf8"), html);
    const fallbackHtml = readFileSync(fallback, "utf8");
    assert(!fallbackHtml.includes("<private>"));
    const missing = invoke(program, [], -1);
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.stdout.toString(), "");
    const manual = missing.stderr.toString().trim().split("\n").at(-1);
    assert(manual && dirname(manual) === temp);
    assert.equal(statSync(manual).mode & 0o777, 0o600);
    assert.equal(readFileSync(launched, "utf8"), fallback);
    return [data, snapshot(fallbackHtml, true), snapshot(readFileSync(manual, "utf8"), true)];
  }
  assert.deepEqual(checkLauncher("blood"), checkLauncher("reference"));
  console.log("✓ open matched help, filters, private snapshots and browser fallback with isolated launchers");
}

try {
  // Exercise a relocated native binary with no sibling assets or source tree.
  copyFileSync(join(import.meta.dir, "agent-smith"), programs.blood[0]);
  setup("reference");
  setup("blood");
  checkOpen();
  await checkService();
  await checkNotifications();
  await Promise.all([checkFilteredRuns("blood"), checkFilteredRuns("reference")]);
  await Promise.all([checkLive("blood"), checkLive("reference")]);
  console.log("✓ live dashboard filters, private fields, incremental updates and shutdown");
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
        assert(!actual.includes("same-call"));
        if (args.length === 1 && args[0] === "dashboard") {
          const steps = snapshot(actual, true).replay["1"];
          assert.equal(steps.length, 9);
          assert.deepEqual(steps[1].slice(1), ["site", "tool_attempt", "Bash"]);
          assert.equal(steps[2][2], "command_failure");
          assert(!steps.some((step: string[]) => step[2] === "tool_failure"));
        }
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
