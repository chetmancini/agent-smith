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
