import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { collectDashboard } from "../src/lib/dashboard/data";
import { renderHtml } from "../src/lib/dashboard/html";
import { summarize } from "../src/lib/dashboard/model";
import { createEvent } from "../src/lib/events";
import { resolvePaths } from "../src/lib/paths";
import { recordRecommendationOutcome } from "../src/lib/recommendation-history";
import { appendEvent } from "../src/lib/store";

describe("dashboard", () => {
  let root: string;
  const previous = process.env.METRICS_DIR;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "smith-dashboard-"));
    process.env.METRICS_DIR = root;
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.METRICS_DIR;
    else process.env.METRICS_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const emit = (eventType: string, tool = "claude", day = "01", metadata: Record<string, unknown> = {}) =>
    appendEvent(
      resolvePaths(),
      createEvent({ tool, eventType, sessionId: "sensitive-session", timestamp: `2026-05-${day}T19:00:00Z`, metadata }),
    );
  async function cli(...args: string[]) {
    let stdout = "";
    await runCli(args, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        throw new Error(text);
      },
      readStdin: async () => "",
      isTTY: false,
    });
    return stdout;
  }
  test("deduplicates a failed invocation within its own project and agent, preserving events and session totals", () => {
    for (const tool of ["claude", "codex"]) {
      emit("session_start", tool, "01", { cwd: "/home/work/site" });
      emit("tool_attempt", tool, "01", { tool_name: "Bash" });
      emit("tool_failure", tool, "01", { tool_name: "Bash", tool_use_id: "call" });
      emit("command_failure", tool, "01", { tool_use_id: "call" });
    }
    emit("permission_auto_denied", "claude", "02");
    emit("test_failure_loop", "claude", "03", { cwd: "/work/docs" });
    emit("context_compression", "claude", "03");
    emit("subagent_start", "claude", "03");
    emit("clarifying_question", "claude", "03");
    const data = collectDashboard();
    const all = summarize(data);
    expect(all.sessions).toHaveLength(2);
    expect(all.issues).toHaveLength(4);
    expect(all.events).toBe(13);
    expect(all.tools).toEqual([["Bash", 2]]);
    expect(all.affected).toBe(2);
    expect(all.mostAffected?.name).toBe("site");
    expect(all.subagents).toBe(1);
    expect(all.compressions).toBe(1);
    expect(all.clarifications).toBe(1);
    expect(all.buckets.map((b) => b.sessions)).toEqual([2, 1, 1]);
    const selection = { tool: "claude", project: "site" };
    expect(summarize(data, selection).issues).toHaveLength(2);
    expect(summarize(collectDashboard(resolvePaths(), selection)).issues).toHaveLength(2);
    expect(summarize(collectDashboard()).events).toBe(all.events);
  });
  test("separates zeros, missing instrumentation and unexpected observations across filters", async () => {
    emit("session_start", "claude", "01", { cwd: "/work/old" });
    emit("permission_denied", "claude", "01");
    emit("permission_request", "claude", "01");
    emit("session_start", "codex", "10", { cwd: "/work/new" });
    emit("command_failure", "codex", "10", { tool_use_id: "same" });
    emit("tool_failure", "codex", "10", { tool_use_id: "same" });
    emit("session_start", "opencode", "10", { cwd: "/work/new" });
    emit("session_start", "custom", "10");
    emit("tool_attempt", "custom", "10");
    emit("__proto__", "custom", "10");
    const data = collectDashboard();
    const all = summarize(data);
    const metric = (key: string, tool: string) =>
      all.coverage.find((row) => row.key === key)?.hosts.find((h) => h.tool === tool);
    expect(metric("permission_denied", "claude")).toMatchObject({ support: "unavailable", count: 1 });
    expect(metric("permission_denied", "opencode")).toMatchObject({ support: "supported", count: 0 });
    expect(metric("permission_request", "claude")).toMatchObject({ support: "supported", count: 1 });
    expect(metric("permission_denied", "codex")).toMatchObject({ support: "unavailable", count: null });
    expect(metric("command_failure", "codex")?.count).toBe(1);
    expect(metric("tool_failure", "codex")).toMatchObject({ support: "limited", count: 1, note: "Bash only" });
    expect(metric("tool_attempt", "custom")).toMatchObject({ support: "unknown", count: 1 });
    expect(metric("test_failure_loop", "custom")).toMatchObject({ support: "unknown", count: null });
    expect(all.issues).toHaveLength(2);
    expect(summarize(data, { project: "new" }).callsAvailable).toBe(false);
    expect(summarize(data, { project: "old" }).callsAvailable).toBe(true);
    const filtered = collectDashboard(resolvePaths(), { days: 1 });
    expect(JSON.stringify(filtered)).not.toContain("claude");
    expect(summarize(filtered).coverage).toEqual(summarize(data, { days: 1 }).coverage);
    const text = await cli("dashboard", "--tool", "codex");
    expect(text).toContain("Telemetry coverage");
    expect(text).toMatch(/Tool calls\s+—/);
    expect(text).toMatch(/Tool failures\s+1†/);
    const json = JSON.parse(await cli("dashboard", "--tool", "opencode", "--format", "json"));
    expect(
      json.coverage.every(
        (row: { hosts: { tool: string }[] }) => row.hosts.length === 1 && row.hosts[0].tool === "opencode",
      ),
    ).toBe(true);
    expect(json.coverage.find((row: { key: string }) => row.key === "tool_attempt").total).toBeNull();
  });

  test("uses a fixed UTC window, includes quiet days and removes older rows before embedding", () => {
    emit("command_failure", "claude", "01", { cwd: "/project/older" });
    emit("command_failure", "claude", "09", { cwd: "/project/current" });
    emit("session_start", "codex", "11");
    const data = collectDashboard(resolvePaths(), { days: 3 });
    const result = summarize(data);
    expect(result.from).toBe("2026-05-09");
    expect(result.end).toBe("2026-05-11");
    expect(result.buckets.map((b) => b.issues)).toEqual([1, 0, 0]);
    expect(summarize(data, { tool: "claude", days: 1 }).sessions).toHaveLength(0);
    expect(renderHtml(data)).not.toContain('"older"');
    expect(summarize(collectDashboard(resolvePaths(), { days: 3650 })).buckets.length).toBeLessThan(60);
  });
  test("limits usage to sessions entirely in scope with recorded totals", () => {
    emit("session_start", "claude", "01", { cwd: "/work/site" });
    emit("session_stop", "claude", "02");
    emit("session_start", "codex", "02", { cwd: "/work/site" });
    collectDashboard();
    const db = new Database(resolvePaths().dbFile);
    db.exec("UPDATE sessions SET input_tokens=10,output_tokens=15,estimated_cost_usd=0.5 WHERE tool='claude'");
    db.close();
    const data = collectDashboard();
    expect(summarize(data).usage).toEqual({ sessions: 1, input: 10, output: 15, cost: 0.5 });
    expect(summarize(data, { days: 1 }).usage.sessions).toBe(0);
    expect(summarize(data, { tool: "codex" }).usage.sessions).toBe(0);
    emit("session_start", "claude", "03", { cwd: "/work/docs" });
    expect(summarize(collectDashboard(resolvePaths(), { project: "site" })).usage.sessions).toBe(0);
  });
  test("repairs legacy Windows project labels before filtering and exporting snapshots", async () => {
    const paths = resolvePaths();
    const cwd = "C:\\Users\\private-user\\site";
    emit("session_start", "claude", "01", { cwd });
    emit("command_failure", "claude");
    collectDashboard();
    const db = new Database(paths.dbFile);
    try {
      // Simulate a pre-migration database, including the inherited failure label.
      db.exec("PRAGMA user_version = 0");
      db.query("UPDATE sessions SET project=?, estimated_cost_usd=1.25").run(cwd);
      db.query("UPDATE events SET project=?").run(cwd);
      emit("session_start", "codex", "02", { cwd: "\\\\private-host\\share\\site" });
      const json = await cli("dashboard", "--format", "json", "--project", "site");
      expect(JSON.parse(json)).toMatchObject({ events: 3, usage: { cost: 1.25 } });
      expect(JSON.parse(json).issues).toHaveLength(1);
      const html = await cli("dashboard", "--format", "html");
      expect(json + html).not.toMatch(/private-user|private-host/);
      expect(db.query("SELECT cwd,project FROM sessions WHERE tool='claude'").get()).toEqual({ cwd, project: "site" });
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    } finally {
      db.close();
    }
  });

  test("compares the targeted session rate across an edit without mixing projects, hosts, or windows", async () => {
    const paths = resolvePaths();
    for (const signal of ["failures", "contextCompression", "clarifications", "permissionDenials"] as const) {
      recordRecommendationOutcome({
        paths,
        repoRoot: "/private/location/repo",
        project: "site",
        tool: "codex",
        runId: signal,
        iterationIndex: 1,
        state: "resolved",
        applySummary: "changed",
        changedFiles: ["hidden.md"],
        recommendation: {
          id: signal,
          signal,
          title: "Fix",
          priority: "medium",
          category: "workflow",
          rationale: "test",
          evidence: [],
          actions: [],
        },
      });
    }
    const db = new Database(paths.dbFile);
    db.run("UPDATE recommendation_attempts SET recorded_at = '2026-05-16T12:00:00.000Z'");
    db.close();
    const add = (sessionId: string, time: string, eventType: string, tool = "codex", project = "site") =>
      appendEvent(
        paths,
        createEvent({
          tool,
          sessionId,
          eventType,
          timestamp: `2026-05-${time}:00:00Z`,
          metadata: { cwd: `/work/${project}` },
        }),
      );
    for (let i = 0; i < 5; i++) {
      add(`before-${i}`, "15T23", i < 3 ? "command_failure" : "session_start");
      add(`after-${i}`, "16T13", i === 0 ? "tool_failure" : "session_start");
    }
    add("before-0", "16T11", "session_error");
    add("after-0", "17T01", "permission_auto_denied");
    add("after-0", "17T01", "context_compression");
    add("overlap", "16T11", "command_failure");
    add("overlap", "16T13", "command_failure");
    add("other", "16T13", "command_failure", "claude");
    add("other", "16T13", "command_failure", "codex", "docs");
    add("late", "30T12", "command_failure");
    add("early", "02T11", "command_failure");
    const data = collectDashboard();
    const model = summarize(data);
    expect(model.fixes.map((f) => f.measurement?.status)).toEqual(["unavailable", "unchanged", "higher", "lower"]);
    expect(model.fixes[0].measurement?.after).toMatchObject({ affected: 1, sessions: 5, rate: null });
    expect(await cli("dashboard")).toContain("Permission denials · Not collected by default");
    expect(model.fixes[3].measurement).toMatchObject({
      before: { sessions: 5, affected: 3, rate: 0.6 },
      after: { sessions: 5, affected: 1, rate: 0.2 },
    });
    expect(model.resolved).toBe(4);
    expect(summarize(data, { days: 15 }).fixes[3].measurement?.status).toBe("insufficient_data");
    expect(
      JSON.parse(await cli("dashboard", "--project", "site", "--format", "json")).fixes[3].measurement.status,
    ).toBe("lower");
    expect(await cli("dashboard")).toContain("Failures · lower");
    expect(renderHtml(data)).not.toContain("hidden.md");
    // Restrict the view to May 15–30. Hidden activity cannot turn a partial
    // session into an apparently clean session on either side of the edit.
    for (let i = 0; i < 5; i++) {
      add(`long-${i}`, "01T12", "command_failure");
      add(`long-${i}`, "15T12", "tool_attempt");
      add(`spanning-${i}`, "14T12", "command_failure");
      add(`spanning-${i}`, "16T14", "tool_attempt");
    }
    add("before-1", "14T23", "command_failure");
    const full = collectDashboard();
    const filtered = collectDashboard(paths, { days: 16 });
    expect(renderHtml(filtered)).not.toContain("2026-05-14");
    expect(summarize(full).fixes[3].measurement?.before).toMatchObject({ sessions: 5, affected: 3 });
    for (const result of [
      summarize(full, { days: 16 }),
      summarize(filtered),
      summarize(JSON.parse(JSON.stringify(filtered))),
    ]) {
      expect(result.fixes[3].measurement).toMatchObject({
        before: { sessions: 4, affected: 2 },
        after: { sessions: 5, affected: 1 },
        status: "insufficient_data",
      });
      expect(result.sessions.length).toBeGreaterThan(20);
    }
    const legacy = new Database(paths.dbFile);
    legacy.run("DROP TABLE recommendation_signals");
    legacy.close();
    expect(summarize(collectDashboard()).fixes[0].measurement).toBeNull();
  });
  test("counts actual loop outcomes separately even without event history", () => {
    for (const state of ["blocked", "no_changes", "partial", "resolved"] as const) {
      recordRecommendationOutcome({
        paths: resolvePaths(),
        repoRoot: state === "resolved" ? "C:\\private-user\\site" : "/private/location/site",
        tool: "codex",
        runId: state,
        iterationIndex: 1,
        state,
        applySummary: "internal summary",
        changedFiles: state === "resolved" ? ["hidden.md"] : [],
        recommendation: {
          id: "wording",
          title: "Clarify steps",
          priority: "medium",
          category: "prompt",
          rationale: "example",
          evidence: [],
          actions: [],
        },
      });
    }
    const data = collectDashboard();
    const result = summarize(data);
    expect(result.sessions).toHaveLength(0);
    expect(result.coverage.every((row) => row.hosts[0].count === null)).toBe(true);
    expect(result.fixes).toHaveLength(4);
    expect(collectDashboard(resolvePaths(), { project: "site" }).fixes).toHaveLength(4);
    expect(renderHtml(data)).not.toContain("private-user");
    expect(result.resolved).toBe(1);
    expect(result.fixes[0]).toMatchObject({ files: 1, state: "resolved", project: "site" });
    expect(summarize(data, { project: "elsewhere" }).fixes).toHaveLength(0);
    expect(summarize(data, { tool: "claude" }).resolved).toBe(0);
    expect(JSON.stringify(data)).not.toMatch(/internal summary|hidden.md|private\/location/);
    expect(collectDashboard(resolvePaths(), {}, true).fixes[0].detail).toBe("internal summary");
  });
  test("open documents the browser shortcut and rejects export-only options", async () => {
    expect(await cli("--help")).toContain("agent-smith open");
    expect(await cli("open", "--help")).toContain("default browser");
    await expect(cli("open", "--format", "text")).rejects.toThrow("Unknown open argument");
    await expect(cli("open", "--output", "custom.html")).rejects.toThrow("Unknown open argument");
    await expect(cli("open", "--days", "0")).rejects.toThrow("--days");
  });

  test.skipIf(process.platform === "win32")(
    "open launches fresh private reports from any directory and prints a fallback path on failure",
    () => {
      const temp = join(root, "temp & reports");
      mkdirSync(temp);
      const launcher = join(root, process.platform === "darwin" ? "open" : "xdg-open");
      const log = join(root, "launched");
      writeFileSync(
        launcher,
        `#!/bin/sh
test "$#" -eq 1 && test -s "$1" || exit 2
printf '%s' "$1" > "$LAUNCH_LOG"
exit "$LAUNCH_STATUS"
`,
        { mode: 0o700 },
      );
      const launch = (status: number, ...args: string[]) =>
        Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli.ts"), "open", ...args], {
          cwd: root,
          env: { ...process.env, PATH: root, TMPDIR: temp, LAUNCH_LOG: log, LAUNCH_STATUS: String(status) },
        });
      emit("session_start", "codex", "01", { cwd: "/work/site" });
      emit("session_start", "claude", "01", { cwd: "/work/site" });
      const first = launch(0, "--tool", "codex", "--project", "site", "--days", "7");
      expect(first.exitCode).toBe(0);
      const file = readFileSync(log, "utf8");
      expect(first.stdout.toString()).toContain(file);
      expect(file).toStartWith(temp);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const html = readFileSync(file, "utf8");
      const payload = JSON.parse(html.match(/id="snapshot" type="application\/json">(.+?)<\/script>/)?.[1] ?? "");
      expect(payload.scope).toEqual({ tool: "codex", project: "site", days: 7 });
      expect(payload.activity).toHaveLength(1);
      expect(payload.activity[0].tool).toBe("codex");

      const second = launch(3);
      const fallback = readFileSync(log, "utf8");
      expect(second.exitCode).toBe(1);
      expect(second.stderr.toString()).toContain(fallback);
      expect(second.stdout.toString()).toBe("");
      expect(fallback).not.toBe(file);
      expect(readFileSync(fallback, "utf8")).toContain("<!doctype html>");
      expect(readFileSync(file, "utf8")).toBe(html);
    },
  );

  test("exports an offline private HTML file and protects existing files and raw telemetry", async () => {
    const path = join(root, "report.html");
    const malicious = '</script><script>alert("injected")</script>';
    emit("tool_failure", "custom", "01", {
      cwd: "/private/root/site",
      command: "private command",
      error: "sensitive error",
      tool_name: malicious,
    });
    emit("clarifying_question", "custom", "01", { prompt_snippet: "private prompt" });
    await cli("dashboard", "--output", path);
    const html = readFileSync(path, "utf8");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(html).toContain("Activity overview");
    expect(html).not.toContain(malicious);
    expect(html).not.toMatch(/sensitive-session|private command|sensitive error|private prompt|private\/root/);
    expect(html).not.toContain("<script src=");
    expect(html).not.toContain("connect-src");
    expect(html).not.toContain("fetch(");
    const fonts = [...html.matchAll(/data:font\/woff2;base64,([A-Za-z0-9+/=]+)/g)];
    expect(fonts).toHaveLength(2);
    for (const [, encoded] of fonts) {
      const font = Buffer.from(encoded, "base64");
      expect(font.toString("ascii", 0, 4)).toBe("wOF2");
      expect(font.readUInt32BE(8)).toBe(font.length);
    }
    expect(html).toContain("font-src data:");
    expect(html).toContain("SIL OPEN FONT LICENSE");
    const payload = JSON.parse(html.match(/id="snapshot" type="application\/json">(.+?)<\/script>/)?.[1] ?? "");
    expect(payload.issues[0].operation).toBe(malicious);
    expect(payload.replay["1"].map((row: string[]) => row.slice(2))).toEqual([
      ["tool_failure", ""],
      ["clarifying_question", ""],
    ]);
    await expect(cli("dashboard", "--output", path)).rejects.toThrow("EEXIST");
    const json = JSON.parse(await cli("dashboard", "--include-details", "--format", "json"));
    expect(json.issues[0].detail).toBe("sensitive error");
    expect(json.replay).toBeUndefined();
    expect(await cli("report", "--format", "html")).toContain("<!doctype html>");
  });
  test("supports empty stores, rejects invalid options and emits plain terminal text when piped", async () => {
    expect(await cli("dashboard")).toContain("No activity");
    await expect(cli("dashboard", "--days", "0")).rejects.toThrow("--days");
    await expect(cli("dashboard", "--days", "2abc")).rejects.toThrow("--days");
    await expect(cli("dashboard", "--format", "pdf")).rejects.toThrow("Unsupported");
    emit("permission_denied", "custom", "01", { tool_name: "\u001b[31mexample" });
    const text = await cli("dashboard");
    expect(text).toContain("Permission denied");
    expect(text).toContain("custom");
    expect(text).not.toContain("\u001b");
    expect(JSON.parse(await cli("dashboard", "--tool", "missing", "--format", "json")).sessions).toEqual([]);
  });
});
