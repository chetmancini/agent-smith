import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvent } from "../src/lib/events";
import { resolvePaths } from "../src/lib/paths";
import { appendEvent, readEventsSince, readWatchTail, watchProject } from "../src/lib/store";

describe("incremental JSONL reads", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "smith-store-"));
    file = join(dir, "events.jsonl");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("append removes writer registrations on success and failure", () => {
    const paths = resolvePaths({ METRICS_DIR: dir });
    const event = createEvent({ eventType: "session_end" });
    const markers = () => fs.readdirSync(dir).filter((name) => name.startsWith(".events-writer."));
    appendEvent(paths, event);
    expect(markers()).toEqual([]);
    expect(() => appendEvent({ ...paths, eventsFile: dir }, event)).toThrow();
    expect(markers()).toEqual([]);
  });

  test("idle polls read no data and appends read only the new range", () => {
    const prefix = "old data\n".repeat(20000);
    const cursor = Buffer.byteLength(prefix);
    writeFileSync(file, prefix);
    const event = createEvent({ eventType: "session_end" });
    const appended = `${JSON.stringify(event)}\n`;
    const reads = spyOn(fs, "readSync");
    try {
      expect(readEventsSince(file, cursor)).toEqual({ events: [], nextOffset: cursor, skippedLines: 0 });
      expect(reads).not.toHaveBeenCalled();
      appendFileSync(file, appended);
      expect(readEventsSince(file, cursor)).toEqual({
        events: [event],
        nextOffset: cursor + Buffer.byteLength(appended),
        skippedLines: 0,
      });
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0].slice(3)).toEqual([Buffer.byteLength(appended), cursor]);
    } finally {
      reads.mockRestore();
    }
  });

  test("missing files, split UTF-8, long records and truncation preserve complete byte offsets", () => {
    expect(readEventsSince(file, 12)).toEqual({ events: [], nextOffset: 0, skippedLines: 0 });
    const event = createEvent({ eventType: "tool_failure", metadata: { error: `${"x".repeat(150000)}🌿` } });
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
    const split = bytes.indexOf("🌿") + 1;
    const prefix = "bad\n\n";
    writeFileSync(file, prefix);
    appendFileSync(file, bytes.subarray(0, split));
    expect(readWatchTail(file, 0, {}, new Map()).nextOffset).toBe(prefix.length);
    const first = readEventsSince(file);
    expect(first).toEqual({ events: [], nextOffset: prefix.length, skippedLines: 1 });
    appendFileSync(file, bytes.subarray(split));
    const second = readEventsSince(file, first.nextOffset);
    expect(second).toEqual({ events: [event], nextOffset: prefix.length + bytes.length, skippedLines: 0 });
    expect(readWatchTail(file, 0, {}, new Map()).nextOffset).toBe(second.nextOffset);
    writeFileSync(file, "bad\n");
    expect(readEventsSince(file, second.nextOffset)).toEqual({ events: [], nextOffset: 4, skippedLines: 1 });
  });
  test("a bounded tail resolves later project names, wraps in order and resumes at a partial line", () => {
    const line = (n: number, cwd?: string) =>
      JSON.stringify(
        createEvent({ sessionId: "same", tool: "codex", eventType: "tool_attempt", metadata: { n, cwd } }),
      );
    const complete = `${[line(1), line(2), line(3), line(4, "/work/demo"), line(5, "/work/other")].join("\n")}\n`;
    writeFileSync(file, complete + line(6));
    const recent = readWatchTail(file, 3, {}, new Map());
    expect(recent.events.map(watchProject)).toEqual(["demo", "demo", "other"]);
    const tail = readWatchTail(file, 2, { project: "demo" }, new Map());
    expect(tail.nextOffset).toBe(Buffer.byteLength(complete));
    expect(tail.events.map((event) => event.metadata.n)).toEqual([3, 4]);
    expect(tail.events.map(watchProject)).toEqual(["demo", "demo"]);
    appendFileSync(file, "\n");
    expect(readEventsSince(file, tail.nextOffset).events[0].metadata.n).toBe(6);
  });
});
