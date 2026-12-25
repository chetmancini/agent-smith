import { readFileSync } from "node:fs";
import { type AgentSmithEvent, parseEventLine } from "../../src/lib/events";
import { type EventChunk, readEventsSince, scanEvents } from "../../src/lib/store";

// Whole-file control adapted from 13ecec0, using today's event parser.
function wholeFile(file: string, offset: number): EventChunk {
  const buffer = readFileSync(file);
  const start = offset > buffer.length ? 0 : offset;
  const tail = buffer.subarray(start);
  const length = tail.lastIndexOf(10) + 1;
  const events: AgentSmithEvent[] = [];
  let skippedLines = 0;
  for (const line of tail.subarray(0, length).toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    const event = parseEventLine(line);
    if (event) events.push(event);
    else skippedLines++;
  }
  return { events, nextOffset: start + length, skippedLines };
}

const [mode, file, start] = process.argv.slice(2);
const offset = Number(start);
if (mode === "stream") {
  let count = 0;
  const cursor = scanEvents(file, offset, () => count++);
  console.log(JSON.stringify({ count, ...cursor }));
} else {
  if (mode !== "whole" && mode !== "collect") throw new Error("unknown reader");
  const { events, ...cursor } = mode === "whole" ? wholeFile(file, offset) : readEventsSince(file, offset);
  console.log(JSON.stringify({ count: events.length, ...cursor }));
}
