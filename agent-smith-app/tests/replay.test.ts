import { expect, test } from "bun:test";
import { issueCategories } from "../src/lib/dashboard/coverage";
import type { ReplayStep } from "../src/lib/dashboard/model";
import { loadReplay, replayFrames } from "../src/lib/dashboard/replay";
import { channels, createFeed } from "../src/lib/dashboard/feed";

const kinds = new Set(issueCategories.keys());

test("mark only the next matching attempt as a possible retry and require an explicit recovery", () => {
  const { frames } = replayFrames(
    [
      ["01", "site", "tool_failure", "Edit"],
      ["02", "other", "tool_attempt", "Edit"],
      ["03", "site", "tool_attempt", "Read"],
      ["04", "site", "tool_attempt", "Edit"],
      ["05", "site", "tool_attempt", "Edit"],
      ["06", "site", "test_failure_loop", ""],
      ["07", "site", "test_recovered", ""],
      ["08", "site", "session_stop", ""],
    ],
    kinds,
  );
  expect(frames.map((row) => row.tone)).toEqual([
    "fault",
    "normal",
    "normal",
    "retry",
    "normal",
    "fault",
    "recovery",
    "normal",
  ]);
  expect(frames[3].label).toBe("Possible retry");
  expect(frames.filter((row) => row.issue)).toHaveLength(2);
});

test("freeze a live channel in time order, using arrival order to break ties", () => {
  const feed = createFeed(channels, 5);
  const hit = { seq: 1, id: 1, at: 2, agent: "pi", project: "site", kind: "session_start", operation: "" };
  feed.receive([hit, { ...hit, seq: 2, at: 1 }, { ...hit, seq: 3, id: 2 }, { ...hit, seq: 4 }], 10);
  feed.select(1, 10);
  const steps = feed.selectedEvents();
  feed.receive([{ ...hit, seq: 5 }], 11);
  expect(steps.map((row) => row.seq)).toEqual([2, 1, 4]);
  expect(feed.cursor()).toBe(5);
});

test("issue links distinguish simultaneous failures within the selected date and project", () => {
  const steps: ReplayStep[] = [
    ["01", "site", "tool_failure", "Read"],
    ["02", "site", "tool_attempt", "Read"],
    ["02", "site", "tool_failure", "Edit"],
    ["02", "site", "permission_denied", "Write"],
    ["02", "other", "tool_failure", "Read"],
  ];
  const view = { from: "02", project: "site" };
  const latest = replayFrames(steps, kinds, { ...view, issueFromEnd: 0 });
  expect(latest.frames[0].tone).toBe("normal");
  expect(latest.count).toBe(2);
  expect(latest.frames[latest.start].operation).toBe("Write");
  const prior = replayFrames(steps, kinds, { ...view, issueFromEnd: 1 });
  expect(prior.frames[prior.start].operation).toBe("Edit");
});

test("live replay chooses one source by arrival sequence, even for late or tied events", async () => {
  const signal = new AbortController().signal;
  const buffer: ReplayStep[] = [
    ["01", "site", "tool_attempt", "Edit"],
    ["02", "site", "session_stop", ""],
  ];
  const source = { kind: "channel", channel: 2, instance: "boot", sequence: 9, buffer } as const;
  const steps: ReplayStep[] = [["02", "site", "session_stop", ""]];
  const get = (revision: string) =>
    loadReplay(source, signal, async () => Response.json(steps, { headers: { "X-Smith-Revision": revision } }));
  expect(await get("8")).toEqual({ steps: buffer, buffered: true });
  expect(await get("9")).toEqual({ steps });
  expect(await loadReplay(source, signal, async () => new Response(null, { status: 409 }))).toEqual({
    steps: buffer,
    buffered: true,
  });
});

test("historical replay rejects stale and malformed responses without displaying a different session", async () => {
  const source = { kind: "session", session: 2, generated: "date" } as const;
  const signal = new AbortController().signal;
  const stale = await loadReplay(source, signal, async () => new Response(null, { status: 409 }));
  expect(stale).toEqual({ error: expect.stringContaining("report changed") });
  const invalid = await loadReplay(source, signal, async () => Response.json([["01", null, "tool_failure", {}]]));
  expect(invalid).toEqual({ error: expect.stringContaining("unavailable") });
});

test("incident replay matches the recorded operation, project and instant or requests the live buffer", () => {
  const ts = "2026-01-01T00:00:00Z";
  const steps: ReplayStep[] = [
    [ts, "site", "tool_attempt", "Edit"],
    [ts, "site", "tool_failure", "Edit"],
    [ts, "site", "tool_failure", "Bash"],
    [ts, "other", "tool_failure", "Edit"],
  ];
  const trigger: ReplayStep = [new Date(ts).toISOString(), "site", "tool_failure", "Edit"];
  expect(replayFrames(steps, kinds, { trigger }).start).toBe(1);
  expect(replayFrames(steps.slice(2), kinds, { trigger }).start).toBe(-1);
});

test("replay distinguishes a reported tool success from a possible retry", () => {
  const { frames } = replayFrames([["01", "site", "tool_success", "bash"]], kinds);
  expect(frames[0]).toMatchObject({ tone: "recovery", label: "Tool succeeded", issue: false });
});
