import { expect, test } from "bun:test";
import { replayFrames } from "../src/lib/dashboard/replay";
import { channels, createFeed } from "../src/lib/dashboard/feed";

test("mark only the next matching attempt as a possible retry and require an explicit recovery", () => {
  const frames = replayFrames([
    ["01", "site", "tool_failure", "Edit"],
    ["02", "other", "tool_attempt", "Edit"],
    ["03", "site", "tool_attempt", "Read"],
    ["04", "site", "tool_attempt", "Edit"],
    ["05", "site", "tool_attempt", "Edit"],
    ["06", "site", "test_failure_loop", ""],
    ["07", "site", "test_recovered", ""],
    ["08", "site", "session_stop", ""],
  ]);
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
