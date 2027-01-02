import { expect, test } from "bun:test";
import type { MonitorEvent } from "../src/lib/dashboard/feed";
import { createHistory } from "../src/lib/dashboard/history";
import { analyzeIncidents } from "../src/lib/dashboard/incidents";
import { replayFrames } from "../src/lib/dashboard/replay";
import type { Summary } from "../src/lib/dashboard/model";

const history = createHistory(analyzeIncidents);
const start = Date.parse("2026-12-25T00:00:00Z");
const hit = (seq: number, kind: string, seconds = seq): MonitorEvent => ({
  id: 1,
  agent: "opencode",
  project: "site",
  at: start + seconds * 1000,
  operation: "bash",
  seq,
  kind,
});

test("history restores old runs, late recoveries and repeated failures without crossing stops", () => {
  const events = [
    { ...hit(1, "tool_failure"), target: 1, signature: 1, call: 1 },
    { ...hit(2, "tool_attempt"), call: 1 },
    { ...hit(3, "tool_failure"), target: 1, signature: 1, call: 3 },
    { ...hit(4, "tool_success"), target: 9 },
    { ...hit(5, "tool_success", 4000), call: 3 },
    hit(6, "session_stop", 4001),
    hit(7, "test_failure_loop", 4010),
    { ...hit(8, "session_end", 4020), project: "elsewhere" },
    hit(9, "test_recovered", 4030),
    hit(10, "session_error", 4040),
  ];
  const rows = history.collect(events, "2026-12-25", "site");
  expect(rows.map((row) => [row.trigger.seq, row.reason, row.retries, row.resolvedAt])).toEqual([
    [3, "2 identical bash failures", 1, start + 4000000],
    [7, "Test failure loop", 0, undefined],
    [10, "Session error", 0, undefined],
  ]);
  expect(history.collect(events, "2026-12-26", "")).toEqual([]);
  expect(history.collect(events, "", "elsewhere")).toEqual([]);
});

test("a filtered boundary starts a new run without dropping its first visible incident", () => {
  const rows = history.collect(
    [
      hit(1, "test_failure_loop", 1),
      { ...hit(3, "test_failure_loop", 1), runStart: true },
      hit(4, "test_recovered", 1),
    ],
    "",
    "site",
  );
  expect(rows.map((row) => [row.trigger.seq, row.resolvedAt])).toEqual([
    [1, undefined],
    [3, start + 1000],
  ]);
});

test("compaction history groups completions into separate advisories", () => {
  const compact = (seq: number, seconds = seq) => hit(seq, "context_compression", seconds);
  const events = [
    { ...compact(1), compactionStart: true },
    compact(2),
    compact(3),
    compact(4),
    compact(5, 200),
    compact(6, 201),
  ];
  expect(
    history.collect(events, "", "").map((row) => [row.reason, row.startedAt, row.trigger.seq, row.advisory]),
  ).toEqual([
    ["3 context compactions", start + 2000, 4, true],
    ["2 context compactions", start + 200000, 6, true],
  ]);
});

test("session replay honors exact historical positions before filtering identical timestamps", () => {
  const tied = ["2026-12-25T06:00:00Z", "site", "session_error", ""] as const;
  const view = { step: 2, project: "site" };
  const tape = replayFrames(
    [[tied[0], "other", "tool_attempt", ""], [...tied], [...tied]],
    new Set(["session_error"]),
    view,
  );
  expect(tape.start).toBe(0);
  expect(tape.frames).toHaveLength(2);
  expect(replayFrames([[...tied]], new Set(), view).start).toBe(-1);
});

test("history requests only candidate sessions, batches evidence and rejects stale snapshots", async () => {
  const report = {
    from: "2026-12-25",
    sessions: Array.from({ length: 20 }, (_, i) => ({ name: i + 1, issues: i < 17 ? 1 : 0 })),
    activity: [
      ...Array.from({ length: 16 }, (_, i) => ({ id: i + 1, recorded: { session_error: 1 } })),
      { id: 18, compressions: 1, recorded: {} },
      { id: 18, compressions: 1, recorded: {} },
    ],
  } as unknown as Summary;
  const pages: string[] = [];
  const signal = new AbortController().signal;
  const rows = await history.load(report, "v1", "", signal, async (url, init) => {
    const headers = new Headers(init.headers);
    expect(url).toBe("incidents");
    expect(headers.get("X-Smith-Snapshot")).toBe("v1");
    const batch = headers.get("X-Smith-Sessions") ?? "";
    pages.push(batch);
    return Response.json(batch.split(",").map((key) => [{ ...hit(1, "session_error", Number(key)), id: Number(key) }]));
  });
  expect(pages).toEqual(["1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16", "18"]);
  expect(rows[0].trigger.id).toBe(18);
  expect(rows).toHaveLength(17);
  await expect(history.load(report, "v1", "", signal, async () => new Response(null, { status: 409 }))).rejects.toThrow(
    "report changed",
  );
});

test("revalidate the current outcome cache and discard it when leaving history", async () => {
  const reader = createHistory(analyzeIncidents);
  const report = { from: "", sessions: [{ name: 1, issues: 2 }], activity: [] } as unknown as Summary;
  const signal = new AbortController().signal;
  const load = (version: string, project = "", expected: string | null = null) =>
    reader.load(report, version, project, signal, async (_, init) => {
      expect(new Headers(init.headers).get("If-None-Match")).toBe(expected);
      if (expected) return new Response(null, { status: 304 });
      return Response.json([[hit(1, "session_error")]], { headers: { ETag: '"v1"' } });
    });
  const rows = await load("one");
  expect(await load("two", "", '"v1"')).toEqual(rows);
  expect(await load("three", "other")).toEqual([]);
  reader.clear();
  expect(await load("four", "other")).toEqual([]);
});

test("interrupted history prioritizes missing batches and revalidates earlier sessions before reuse", async () => {
  const reader = createHistory(analyzeIncidents, { windowMs: 120000, batchSize: 1 });
  const report = {
    from: "",
    sessions: [1, 2, 3].map((name) => ({ name, issues: 2 })),
    activity: [],
  } as unknown as Summary;
  const pages: [string, number, string | null][] = [];
  const load = (version: string) => {
    const controller = new AbortController();
    let page = 0;
    return reader.load(report, version, "", controller.signal, async (_, init) => {
      const headers = new Headers(init.headers);
      const id = Number(headers.get("X-Smith-Sessions"));
      const tag = headers.get("If-None-Match");
      pages.push([headers.get("X-Smith-Snapshot") ?? "", id, tag]);
      page++;
      if (page === 2 && version === "a") return new Response(null, { status: 409 });
      if (page === 2 && version === "b") controller.abort();
      if (id === 2 && tag) return new Response(null, { status: 304 });
      const kind = id === 1 && version === "c" ? "stop_failure" : "session_error";
      return Response.json([[{ ...hit(1, kind, id), id }]], { headers: { ETag: version } });
    });
  };
  await expect(load("a")).rejects.toThrow("report changed");
  await expect(load("b")).rejects.toThrow();
  const rows = await load("c");
  expect(pages).toEqual([
    ["a", 1, null],
    ["a", 2, null],
    ["b", 2, null],
    ["b", 3, null],
    ["c", 3, null],
    ["c", 1, "a"],
    ["c", 2, "b"],
  ]);
  expect(rows.map(({ trigger }) => [trigger.id, trigger.kind])).toEqual([
    [3, "session_error"],
    [2, "session_error"],
    [1, "stop_failure"],
  ]);
});

test("late responses cannot replace newer history or repopulate a cleared cache", async () => {
  const reader = createHistory(analyzeIncidents);
  const report = { from: "", sessions: [{ name: 1, issues: 2 }], activity: [] } as unknown as Summary;
  const signal = new AbortController().signal;
  const response = (tag: string) => Response.json([[hit(1, "session_error")]], { headers: { ETag: tag } });
  for (const clear of [false, true]) {
    const late = Promise.withResolvers<Response>();
    const old = reader.load(report, "old", "", signal, () => late.promise);
    if (clear) reader.clear();
    else await reader.load(report, "current", "", signal, async () => response("current"));
    late.resolve(response("obsolete"));
    await old;
    await reader.load(report, "next", "", signal, async (_, init) => {
      expect(new Headers(init.headers).get("If-None-Match")).toBe(clear ? null : "current");
      return response("next");
    });
  }
});

test("rank failure patterns by distinct affected sessions and measure only matching recoveries", () => {
  const rows = history.collect(
    [
      hit(1, "test_failure_loop"),
      hit(2, "test_failure_loop"),
      hit(3, "test_recovered"),
      hit(4, "test_failure_loop"),
      hit(5, "session_stop"),
      hit(6, "session_error"),
      hit(7, "session_error"),
      hit(8, "session_error"),
      hit(9, "session_error"),
      hit(10, "context_compression"),
      hit(11, "context_compression"),
    ],
    "",
    "",
  );
  const another = history.collect(
    [hit(1, "test_failure_loop"), hit(2, "test_recovered", 11)].map((e) => ({ ...e, id: 2 })),
    "",
    "",
  );
  const sessions = [1, 1, 2, 3].map((id) => ({ tool: "opencode", project: "site", id }));
  const { ranked, affected, recurring } = history.patterns(
    [...rows, ...another],
    [...sessions, { tool: "codex", project: "site", id: 4 }, { tool: "opencode", project: "other", id: 5 }],
  );
  expect(affected).toBe(2);
  expect(recurring).toBe(1);
  expect(ranked).toHaveLength(2);
  expect(ranked[0]).toMatchObject({ label: "Test failure loop", affected: 2, total: 3, recovered: 2, median: 6000 });
  expect(ranked[0].items.map((item) => item.trigger.seq)).toEqual([2, 4, 1]);
  expect(ranked[1]).toMatchObject({ label: "Session error", affected: 1, recovered: 0, median: null });
});

test("separate operations, agents and projects without treating the last call as a mixed burst's cause", () => {
  const burst = (id: number, agent: string, project: string, tools: string[]) =>
    history.collect(
      tools.map((operation, i) => ({
        ...hit(i + 1, "tool_failure"),
        id,
        agent,
        project,
        operation,
      })),
      "",
      "",
    );
  const bash = ["Bash", "Bash", "Bash"];
  const rows = [
    ...burst(1, "codex", "site", bash),
    ...burst(2, "codex", "site", ["bash", "bash", "bash", "bash"]),
    ...burst(2, "codex", "site", ["Edit", "Read", "Bash"]),
    ...burst(2, "codex", "other", bash),
    ...burst(3, "opencode", "site", bash),
    ...history.collect(
      [hit(1, "permission_denied"), hit(2, "permission_auto_denied"), hit(3, "permission_granted")],
      "",
      "",
    ),
  ];
  const { ranked } = history.patterns(
    rows,
    rows.map(({ trigger }) => ({ tool: trigger.agent, project: trigger.project, id: trigger.id })),
  );
  expect(ranked).toHaveLength(5);
  expect(ranked[0]).toMatchObject({
    agent: "codex",
    project: "site",
    affected: 2,
    total: 2,
    label: "Tool failures · Bash",
  });
  expect(ranked.find((g) => g.label === "Tool failures")?.affected).toBe(1);
  expect(ranked.find((g) => g.label === "Permission denials · bash")).toMatchObject({ recovered: 1, median: 2000 });
});

test("keep a same-timestamp recovery and possible retries in one pattern after paired failure events", () => {
  const rows = history.collect(
    [
      { ...hit(1, "tool_failure"), signature: 1, call: 1 },
      { ...hit(2, "command_failure"), signature: 1, call: 1 },
      { ...hit(3, "tool_attempt"), call: 1 },
      { ...hit(4, "tool_failure"), signature: 1, call: 2 },
      { ...hit(5, "tool_success", 4), call: 2 },
    ],
    "",
    "",
  );
  const { ranked } = history.patterns(rows, [{ tool: "opencode", project: "site", id: 1 }]);
  expect(ranked[0]).toMatchObject({ retries: 1, recovered: 1, median: 3000 });
  expect(ranked[0].items).toHaveLength(1);
});
