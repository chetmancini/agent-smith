import { expect, test } from "bun:test";
import { channels, createFeed } from "../src/lib/dashboard/feed";

test("monitor sorts latest hits, treats stops immediately and expires after two minutes", () => {
  const hit = { seq: 1, id: 1, agent: "codex", project: "site", at: 100, kind: "session_start", operation: "" };
  expect(channels([], 100).count).toBe(0);
  expect(channels([hit], 120099).count).toBe(1);
  expect(channels([hit], 120100).count).toBe(0);
  const stopped = { ...hit, seq: 2, kind: "session_stop" };
  expect(channels([stopped, hit], 101).count).toBe(0);
  const resumed = { ...hit, seq: 3, at: 200, kind: "tool_attempt", operation: "Edit" };
  const rows = channels([resumed, stopped, { ...hit, id: 2, kind: "session_end", at: 210 }], 220).rows;
  expect(rows[0].last.operation).toBe("Edit");
  expect(rows[1].state).toBe("Ended");
  expect(
    channels(
      Array.from({ length: 8 }, (_, i) => ({ ...hit, id: i })),
      101,
    ).rows,
  ).toHaveLength(8);
});

test("the minute trace buckets by second and follows the selected tape", () => {
  const hit = { seq: 1, id: 1, agent: "codex", project: "site", at: 60000, kind: "tool_attempt", operation: "Read" };
  const history = [
    { ...hit, at: 999, seq: 0 },
    hit,
    { ...hit, seq: 2, at: 1000 },
    { ...hit, seq: 3, id: 2 },
    { ...hit, seq: 4, at: 60001 },
  ];
  const all = channels(history, 60000).bins;
  expect(all).toHaveLength(60);
  expect(all[0]).toBe(1);
  expect(all.at(-1)).toBe(2);
  expect(all.reduce((n, v) => n + v, 0)).toBe(3);
  expect(channels(history, 60000, 2).bins).toEqual([...Array(59).fill(0), 1]);
  expect(channels(history, 60000, 42).bins).toEqual(all);
  expect(channels(history, 120001).bins).toEqual(Array(60).fill(0));
});

test("the selected session stays on the tape when newer sessions fill the list", () => {
  const history = Array.from({ length: 8 }, (_, i) => ({
    seq: i + 1,
    id: i + 1,
    agent: "codex",
    project: "test",
    at: 1000,
    kind: "session_end",
    operation: "",
  }));
  expect(channels(history, 2000).rows.map((r) => r.id)).toEqual([8, 7, 6, 5, 4]);
  const selected = channels(history, 2000, 1);
  expect(selected.rows.map((r) => r.id)).toEqual([1, 8, 7, 6, 5, 4]);
  expect(selected.count).toBe(0);
  expect(selected.bins.at(-2)).toBe(1);
});

test("only consecutive, current arrivals pulse and the cursor survives a disconnect", () => {
  const feed = createFeed(channels, 4);
  const hit = (seq: number, at = 30000) => ({
    seq,
    at,
    id: seq,
    agent: "codex",
    project: "site",
    operation: "Edit",
    kind: "tool_attempt",
  });
  expect(feed.receive([hit(1)], 30000).fresh.size).toBe(0);
  expect(feed.receive([hit(2), hit(3), hit(4, 1)], 31000).fresh).toEqual(new Set([2, 3]));
  expect(feed.receive([], 32000).fresh.size).toBe(0);
  feed.disconnect();
  expect(feed.cursor()).toBe(4);
  expect(feed.receive([hit(5)], 33000).fresh.size).toBe(0);
  expect(feed.receive([hit(6)], 40000).fresh.size).toBe(0);
  expect(feed.receive([hit(7, 42000)], 41000).fresh.size).toBe(0);
  const gap = feed.receive([hit(20, 42000)], 42000);
  expect(gap.fresh.size).toBe(0);
  expect(gap.data.tape.map((e) => e.seq)).toEqual([20]);
  feed.select(20, 42000);
  const empty = feed.reset(42500);
  expect(feed.cursor()).toBe(0);
  expect(empty.rows).toEqual([]);
  expect(empty.tape).toEqual([]);
  expect(empty.selected).toBeUndefined();
  const restart = feed.receive([hit(1, 42000)], 43000);
  expect(restart.data.selected).toBeUndefined();
  expect(restart.data.tape.map((e) => e.seq)).toEqual([1]);
  expect(restart.fresh.size).toBe(0);
});
test("selection scopes the tape until its last retained event is evicted", () => {
  const feed = createFeed(channels, 3);
  const hit = { seq: 1, at: 10000, id: 1, agent: "claude", project: "demo", operation: "Read", kind: "tool_attempt" };
  feed.receive([hit, { ...hit, seq: 2, id: 2 }], 10000);
  const pinned = feed.select(1, 10000);
  expect(pinned.tape).toEqual([hit]);
  expect(pinned.rows[0].state).toBe("Read");
  expect(pinned.rows[0].marks.get(0)).toBe(1);
  expect(feed.receive([{ ...hit, seq: 3, id: 2 }], 11000).data.selected).toBe(1);
  const next = feed.receive([{ ...hit, seq: 4, id: 2 }], 12000);
  expect(next.data.selected).toBeUndefined();
  expect(next.data.tape.map((e) => e.seq)).toEqual([4, 3, 2]);
});

function observed(seq: number, kind = "tool_failure", at = seq * 1000) {
  return { seq, id: 1, agent: "claude", project: "site", at, kind, operation: "Bash" };
}

test("a burst counts invocations, anchors the retained failure and respects the two-minute boundary", () => {
  const paired = [
    { ...observed(1), call: 1 },
    { ...observed(2, "command_failure"), call: 1, operation: "" },
    observed(3),
  ];
  expect(channels(paired, 4000).incidents).toEqual([]);
  const last = observed(4, "tool_failure", 121000);
  const data = channels([last, ...paired], 121001);
  expect(data.rows[0].state).toBe("Struggling");
  expect(data.incidents).toEqual([{ trigger: last, reason: "3 Bash failures", stalled: false }]);
  expect(channels([observed(1), observed(2), { ...last, at: 121001 }], 121001).incidents).toEqual([]);
  expect(channels([...paired, last], 120999).incidents).toEqual([]);
});

test("silence only suggests a stall after observed attempts and unresolved failures, and expires", () => {
  const burst = [observed(2), observed(3), observed(4)];
  const attempt = observed(1, "tool_attempt");
  const run = [attempt, ...burst];
  for (const sparse of [[attempt], [observed(1, "session_start")], burst]) {
    expect(channels(sparse, 124000).rows[0].state).toBe("Idle");
  }
  expect(channels(run, 123999).rows[0].state).toBe("Struggling");
  expect(channels(run, 124000).rows[0].state).toBe("Stalled?");
  expect(channels(run, 124000).count).toBe(0);
  expect(channels(run, 904000).incidents).toEqual([]);
  for (const kind of ["tool_success", "session_stop", "session_end", "session_start"]) {
    expect(channels([...run, observed(5, kind)], 6000).incidents).toEqual([]);
  }
  expect(channels([...run, observed(5, "tool_attempt")], 125000).incidents).toEqual([]);
});

test("incidents stay within a single project, channel and run, including across delayed arrivals", () => {
  const pair = [observed(1), observed(2)];
  for (const extra of [
    { ...observed(3), id: 2 },
    { ...observed(3), project: "other" },
  ]) {
    expect(channels([...pair, extra], 4000).incidents).toEqual([]);
  }
  expect(channels([...pair, observed(3), observed(4, "session_stop", 2500)], 4000).incidents).toEqual([]);
  const feed = createFeed(channels, 5);
  feed.receive([...pair, observed(3)], 4000);
  expect(feed.receive([observed(9)], 5000).data.incidents).toEqual([]);
});

test("denials, test loops and compactions use recorded evidence and clear on recovery", () => {
  const denial = observed(1, "permission_denied");
  const denied = [denial, observed(2, "permission_auto_denied")];
  expect(channels([denial], 3000).incidents).toEqual([]);
  expect(channels(denied, 3000).incidents[0].reason).toBe("2 permission denials");
  expect(channels([...denied, observed(3, "permission_granted")], 3000).incidents).toEqual([]);
  const compact = [observed(1, "context_compression"), observed(2, "context_compression")];
  expect(channels(compact, 3000).incidents[0].reason).toBe("2 context compactions");
  expect(channels(compact, 122000).incidents).toEqual([]);
  const loop = observed(1, "test_failure_loop");
  expect(channels([loop], 2000).incidents[0].trigger).toEqual(loop);
  expect(channels([loop, observed(2, "test_recovered")], 3000).incidents).toEqual([]);
  expect(
    channels(
      [1, 2, 3, 4].map((seq) => observed(seq, "tool_attempt")),
      5000,
    ).incidents,
  ).toEqual([]);
});

test("legacy OpenCode compaction starts do not count toward the two-completion threshold", () => {
  const event = (seq: number) => ({ ...observed(seq, "context_compression"), agent: "opencode" });
  const first = [{ ...event(1), compactionStart: true }, event(2)];
  expect(channels(first, 2000).incidents).toEqual([]);
  const pending = [...first, { ...event(3), compactionStart: true }];
  expect(channels(pending, 3000).incidents).toEqual([]);
  const second = event(4);
  expect(channels([...pending, second], 4000).incidents).toEqual([
    { trigger: second, reason: "2 context compactions", stalled: false },
  ]);
});

test("adjacent anonymous Bash projections from a single hook count once", () => {
  const hits = [observed(1), observed(2, "command_failure", 1000), observed(3)];
  expect(channels(hits, 4000).incidents).toEqual([]);
  expect(channels([...hits, observed(4)], 4000).incidents).toHaveLength(1);
});

test("a permission grant does not erase evidence of unrelated tool failures", () => {
  const events = [observed(1), observed(2), observed(3), observed(4, "permission_granted")];
  expect(channels(events, 5000).incidents[0].trigger.seq).toBe(3);
});

test("possible retries require another attempt of the failing operation between failures", () => {
  const burst = [observed(1), observed(2), observed(4)];
  const attempt = observed(3, "tool_attempt");
  expect(channels([...burst, attempt], 4000).incidents[0].reason).toContain("possible retries");
  expect(channels([...burst, { ...attempt, operation: "Edit" }], 4000).incidents[0].reason).toBe("3 Bash failures");
});

test("success clears only its own failure, never a different operation, target, project or test loop", () => {
  const failures = [observed(1), observed(2), observed(3)].map((e) => ({ ...e, target: 9 }));
  const ok = { ...observed(4, "tool_success"), target: 9 };
  for (const unrelated of [
    { ...ok, operation: "Read" },
    { ...ok, target: 10 },
    { ...ok, project: "other" },
    { ...ok, id: 2 },
    observed(4, "test_recovered"),
    observed(4, "tool_success"),
  ]) {
    const data = channels([...failures, unrelated], 5000);
    expect(data.incidents[0]?.trigger.seq).toBe(3);
    expect(data.outcomes[0]?.resolvedAt).toBeUndefined();
  }
  expect(channels([...failures, ok], 5000).incidents).toEqual([]);
  const loop = observed(1, "test_failure_loop");
  expect(channels([loop, ok], 5000).incidents[0]?.reason).toBe("Test failure loop");
});

test("identical failures open early, track possible retries, and resolve only on evidence", () => {
  const first = { ...observed(1), signature: 1, target: 1, call: 1 };
  const same = { ...observed(4), signature: 1, target: 1, call: 4 };
  const attempt = { ...observed(3, "tool_attempt"), target: 1 };
  const run = [first, { ...first, seq: 2, kind: "command_failure" }, attempt, same];
  expect(channels([first, { ...same, signature: 4 }], 5000).incidents).toHaveLength(0);
  expect(channels([first, { ...same, call: 1 }], 5000).incidents).toHaveLength(0);
  expect(channels(run, 5000).incidents[0].reason).toContain("identical");
  const retried = [...run, { ...attempt, seq: 5, at: 5100 }, { ...attempt, seq: 6, at: 5200, target: 2 }];
  const open = channels(retried, 6000);
  expect(open.outcomes[0]).toMatchObject({ startedAt: 1000, retries: 2, trigger: same });
  expect(open.outcomes[0].resolvedAt).toBeUndefined();
  const closed = channels([...retried, { ...observed(7, "tool_success", 131000), target: 1 }], 132000);
  expect(closed.incidents).toHaveLength(0);
  expect(closed.outcomes[0]).toMatchObject({ startedAt: 1000, resolvedAt: 131000, retries: 2 });
});

test("explicit errors alert immediately even when OpenCode stops the session", () => {
  for (const kind of ["session_error", "stop_failure"]) {
    const error = observed(1, kind);
    const data = channels([error, observed(2, "session_stop")], 3000);
    expect(data.incidents[0].trigger).toBe(error);
    expect(data.count).toBe(0);
    expect(data.outcomes[0].resolvedAt).toBeUndefined();
    expect(channels([error, observed(2, "session_start")], 3000).incidents).toHaveLength(0);
    expect(channels([error], 121000).incidents).toHaveLength(0);
  }
});

test("ending a run or losing the buffer never manufactures a recovery", () => {
  const loop = observed(1, "test_failure_loop");
  const passed = observed(3, "test_recovered");
  expect(channels([loop, passed], 4000).outcomes[0]).toMatchObject({ resolvedAt: 3000, startedAt: 1000 });
  expect(channels([loop, observed(2, "session_end"), passed], 4000).outcomes[0]?.resolvedAt).toBeUndefined();
  expect(channels([loop], 901000).outcomes).toHaveLength(0);
  const feed = createFeed(channels, 4);
  feed.receive([loop], 1000);
  expect(feed.receive([passed], 4000).data.outcomes).toHaveLength(0);
});

test("linked attempts count once and a late result cannot clear a newer failure", () => {
  const failure = { ...observed(1), signature: 1, target: 1, call: 1 };
  const again = { ...failure, seq: 3, at: 3000, call: 3 };
  const run = [failure, { ...observed(2, "tool_attempt"), call: 1 }, again];
  const success = { ...observed(4, "tool_success"), call: 3 };
  for (const result of [
    { ...success, call: 1 },
    { ...success, target: 2 },
    { ...success, operation: "" },
    { ...success, call: 10 },
  ]) {
    expect(channels([...run, result], 5000).incidents).toHaveLength(1);
  }
  expect(channels([...run, success], 5000).outcomes[0]).toMatchObject({ retries: 1, resolvedAt: 4000 });
});

test("a mixed burst requires each affected operation to recover", () => {
  const run = [observed(1), observed(2), { ...observed(3), operation: "Edit" }, observed(4, "tool_success")];
  expect(channels(run, 5000).incidents).toHaveLength(1);
  const result = channels([...run, { ...observed(5, "tool_success"), operation: "Edit" }], 6000);
  expect(result.incidents).toHaveLength(0);
  expect(result.outcomes[0].resolvedAt).toBe(5000);
});

test("a grant applies to the denied operation only", () => {
  const run = [
    observed(1, "permission_denied"),
    observed(2, "permission_denied"),
    { ...observed(3, "permission_granted"), operation: "Edit" },
  ];
  expect(channels(run, 4000).incidents).toHaveLength(1);
  expect(channels([...run, observed(4, "permission_granted")], 5000).outcomes[0].resolvedAt).toBe(4000);
});

test("a single late failure cannot revive an expired burst", () => {
  const old = [observed(1), observed(2), observed(3)];
  const next = observed(4, "tool_failure", 130000);
  const data = channels([...old, next], 131000);
  expect(data.incidents).toHaveLength(0);
  expect(data.outcomes).toHaveLength(1);
  expect(data.outcomes[0].resolvedAt).toBeUndefined();
});

test("a targetless Codex attempt can suggest a retry only for one outstanding command", () => {
  const failure = { ...observed(1), agent: "codex", target: 1, signature: 1 };
  const next = { ...failure, seq: 2, at: 2000 };
  const attempt = { ...observed(4, "tool_attempt"), agent: "codex" };
  expect(channels([failure, next, attempt], 5000).outcomes[0].retries).toBe(1);
  const other = { ...failure, target: 3, seq: 3, at: 3000 };
  expect(channels([failure, next, other, attempt], 5000).outcomes[0].retries).toBe(0);
});

test("duplicate stop notices after an error preserve the immediate warning", () => {
  const error = observed(1, "session_error");
  const data = channels([error, observed(2, "session_stop"), observed(3, "session_stop")], 4000);
  expect(data.incidents[0].trigger).toBe(error);
});
