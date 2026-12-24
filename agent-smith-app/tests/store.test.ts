import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEvent } from "../src/lib/events";
import { readEventsSince, seedWatchProjects } from "../src/lib/store";

describe("incremental JSONL reads", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "smith-store-"));
    file = join(dir, "events.jsonl");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
    expect(seedWatchProjects(file, new Map())).toBe(prefix.length);
    const first = readEventsSince(file);
    expect(first).toEqual({ events: [], nextOffset: prefix.length, skippedLines: 1 });
    appendFileSync(file, bytes.subarray(split));
    const second = readEventsSince(file, first.nextOffset);
    expect(second).toEqual({ events: [event], nextOffset: prefix.length + bytes.length, skippedLines: 0 });
    expect(seedWatchProjects(file, new Map())).toBe(second.nextOffset);
    writeFileSync(file, "bad\n");
    expect(readEventsSince(file, second.nextOffset)).toEqual({ events: [], nextOffset: 4, skippedLines: 1 });
  });
});
