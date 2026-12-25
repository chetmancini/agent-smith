import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSmithEvent } from "../../src/lib/events";
import { type EventChunk, readEventsSince, scanEvents } from "../../src/lib/store";

const dir = mkdtempSync(join(tmpdir(), "smith-parity-"));
const file = join(dir, "events.jsonl");
const event = {
  ts: "2026-06-01T14:22:00.000Z",
  tool: "codex",
  session_id: "東京",
  event_type: "tool_attempt",
  metadata: { command: "echo 🌿\n", nested: [42, true, null, { x: "é" }] },
};
const record = JSON.stringify(event);

function check(offset: number, expected: EventChunk): number {
  assert.deepEqual(readEventsSince(file, offset), expected);
  const events: AgentSmithEvent[] = [];
  const cursor = scanEvents(file, offset, (row) => events.push(row));
  assert.deepEqual({ events, ...cursor }, expected);

  const result = Bun.spawnSync([join(import.meta.dir, "telemetry"), file, String(offset), "--events"]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const lines = result.stdout
    .toString()
    .trimEnd()
    .split("\n")
    .map((s) => JSON.parse(s));
  const { count, ...bloodCursor } = lines.pop();
  assert.equal(count, lines.length);
  assert.deepEqual({ events: lines, ...bloodCursor }, expected);
  return bloodCursor.nextOffset;
}

function idle(offset: number) {
  check(offset, { events: [], skippedLines: 0, nextOffset: offset });
}

try {
  check(42, { events: [], skippedLines: 0, nextOffset: 0 });
  writeFileSync(file, "");
  idle(0);
  const prefix = `${record}\r\n \t\r\n\n{bad}\n`;
  const next = Buffer.from(JSON.stringify({ ...event, ts: "2026-06-01T16:22:00+02:00", extra: true }));
  const split = next.indexOf("🌿") + 2;
  writeFileSync(file, prefix);
  appendFileSync(file, next.subarray(0, split));
  const offset = check(0, { events: [event], skippedLines: 1, nextOffset: Buffer.byteLength(prefix) });
  idle(offset);
  appendFileSync(file, next.subarray(split));
  idle(offset); // Valid JSON still lacks its LF.
  appendFileSync(file, "\n");
  const resumed = check(offset, { events: [event], skippedLines: 0, nextOffset: offset + next.length + 1 });
  idle(resumed);

  const bad = [
    "{}",
    "true",
    "[1]",
    JSON.stringify({ ...event, ts: "bad" }),
    JSON.stringify({ ...event, metadata: [] }),
    JSON.stringify({ ...event, metadata: null }),
    JSON.stringify({ ...event, tool: 0 }),
    JSON.stringify({ ...event, session_id: undefined }),
    `${record} trailing`,
  ];
  // Place the first byte of the emoji at the end of the second 64 KiB block.
  const padding = 2 * 65536 - 1 - Buffer.from(record).indexOf("🌿");
  const large = { ...event, metadata: { ...event.metadata, command: "x".repeat(padding) + event.metadata.command } };
  const complete = [JSON.stringify(large), ...bad, record, ""].join("\n");
  const bytes = Buffer.from(complete);
  appendFileSync(file, bytes.subarray(0, 2 * 65536));
  idle(resumed); // Two full blocks still contain no LF.
  appendFileSync(file, bytes.subarray(2 * 65536));
  appendFileSync(file, "incomplete");
  const end = check(resumed, {
    events: [large, event],
    skippedLines: bad.length,
    nextOffset: resumed + Buffer.byteLength(complete),
  });
  idle(end);
  writeFileSync(file, "oops\n");
  check(end, { events: [], skippedLines: 1, nextOffset: 5 });
  console.log("Blood, scanEvents and readEventsSince matched all expected events, skips and byte offsets.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
