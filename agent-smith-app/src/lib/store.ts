import { createHash, randomUUID } from "node:crypto";
import fs, { type BigIntStats, appendFileSync, closeSync, fstatSync, openSync } from "node:fs";
import { join } from "node:path";

import { type AgentSmithEvent, parseEventLine, projectFromEvent } from "./events";
import { type AgentSmithPaths, ensureMetricsLayout, hardenPrivateFile } from "./paths";

export interface EventFilters {
  tool?: string;
  project?: string;
  since?: string;
  sessionProject?: (tool: string, sessionId: string) => string | null;
}

export interface EventChunk {
  events: AgentSmithEvent[];
  nextOffset: number;
  skippedLines: number;
}

export function appendEvent(paths: AgentSmithPaths, event: AgentSmithEvent): void {
  ensureMetricsLayout(paths);
  const line = `${JSON.stringify(event)}\n`;
  const marker = join(paths.metricsDir, `.events-writer.${process.pid}.${randomUUID()}`);
  fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  try {
    appendFileSync(paths.eventsFile, line, { mode: 0o600 });
    hardenPrivateFile(paths.eventsFile);
  } finally {
    fs.rmSync(marker, { force: true });
  }
}

function openEvents(eventsFile: string): number | null {
  try {
    return openSync(eventsFile, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const blockSize = 64 * 1024;

function readBlock(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let count = 0;
  while (count < length) {
    const read = fs.readSync(fd, buffer, count, length - count, position + count);
    if (!read) break;
    count += read;
  }
  return buffer.subarray(0, count);
}

export function readEventsSince(eventsFile: string, offset = 0): EventChunk {
  const events: AgentSmithEvent[] = [];
  const cursor = scanEvents(eventsFile, offset, (event) => events.push(event));
  return { events, ...cursor };
}

export interface LogCursor {
  nextOffset: number;
  checkpoint: string;
}

// Shared with Blood. Sample only committed bytes, never the unfinished tail.
function checkpoint(fd: number, info: BigIntStats, offset: number) {
  if (!offset) return "";
  const head = Math.min(offset, 128);
  const tail = Math.min(offset - head, 128);
  const hash = createHash("sha256").update(readBlock(fd, 0, head));
  if (tail) hash.update(readBlock(fd, offset - tail, tail));
  return `${offset}:${info.dev}:${info.ino}:${hash.digest("hex")}`;
}

export function scanEvents(eventsFile: string, offset: number, visit: (event: AgentSmithEvent) => void) {
  const { nextOffset, skippedLines } = scanLog(eventsFile, offset, visit);
  return { nextOffset, skippedLines };
}

// Numeric reads are explicit seeks. Only persisted and live cursors need a checkpoint.
export function scanLog(eventsFile: string, cursor: LogCursor | number, visit: (event: AgentSmithEvent) => void) {
  const fd = openEvents(eventsFile);
  if (fd === null) return { nextOffset: 0, skippedLines: 0, checkpoint: "" };
  try {
    const info = fstatSync(fd, { bigint: true });
    const size = Number(info.size);
    if (typeof cursor === "number") return { ...scanSnapshot(fd, size, cursor, visit), checkpoint: "" };
    const { nextOffset, checkpoint: prior } = cursor;
    const resume = nextOffset <= size && (!prior || prior === checkpoint(fd, info, nextOffset));
    const result = scanSnapshot(fd, size, resume ? nextOffset : 0, visit);
    const unchanged = resume && prior && result.nextOffset === nextOffset;
    return { ...result, checkpoint: unchanged ? prior : checkpoint(fd, info, result.nextOffset) };
  } finally {
    closeSync(fd);
  }
}

// Keep the descriptor and end position fixed even if a rollup renames the log.
function scanSnapshot(fd: number, size: number, offset: number, visit: (event: AgentSmithEvent) => void) {
  let position = offset > size ? 0 : offset;
  const result = { nextOffset: position, skippedLines: 0 };
  const pending: Buffer[] = [];
  while (position < size) {
    const block = readBlock(fd, position, Math.min(size - position, blockSize));
    if (!block.length) break;
    const end = block.lastIndexOf(0x0a) + 1;
    if (end > 0) {
      // Decode complete lines only. A read boundary can bisect a UTF-8 character.
      const complete = block.subarray(0, end);
      const bytes = pending.length ? Buffer.concat([...pending, complete]) : complete;
      pending.length = 0;
      for (const line of bytes.toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        const event = parseEventLine(line);
        if (event) visit(event);
        else result.skippedLines++;
      }
      result.nextOffset = position + end;
    }
    if (end < block.length) pending.push(block.subarray(end));
    position += block.length;
  }
  return result;
}

// Resolve project inheritance before selecting the last matching events. Only
// the bounded tail retains full event metadata, even on a multi-GB log.
export function readWatchTail(file: string, limit: number, filters: EventFilters, projects: Map<string, string>) {
  const fd = openEvents(file);
  const events: AgentSmithEvent[] = [];
  if (fd === null) return { events, nextOffset: 0, checkpoint: "" };
  try {
    const info = fstatSync(fd, { bigint: true });
    const size = Number(info.size);
    // Only a project filter needs the index before selection. Otherwise
    // discover projects as we go and decorate the retained events at the end.
    const indexFirst = limit > 0 && !!filters.project;
    if (indexFirst) {
      scanSnapshot(fd, size, 0, (event) => {
        if (!filters.tool || event.tool === filters.tool) rememberProject(event, projects);
      });
    }
    let oldest = 0;
    const { nextOffset } = scanSnapshot(fd, size, 0, (event) => {
      if (!indexFirst) rememberProject(event, projects);
      if (!limit || !matchesEvent(event, filters, projects)) return;
      if (events.length < limit) events.push(event);
      else {
        events[oldest] = event;
        oldest = (oldest + 1) % limit;
      }
    });
    if (!filters.project) {
      for (const event of events) inheritProject(event, filters, projects);
    }
    return {
      events: oldest ? events.slice(oldest).concat(events.slice(0, oldest)) : events,
      nextOffset,
      checkpoint: checkpoint(fd, info, nextOffset),
    };
  } finally {
    closeSync(fd);
  }
}

export function sessionKey(event: Pick<AgentSmithEvent, "tool" | "session_id">): string {
  return JSON.stringify([event.tool, event.session_id]);
}

function rememberProject(event: AgentSmithEvent, projects: Map<string, string>): void {
  const project = projectFromEvent(event);
  if (!project) return;
  const key = sessionKey(event);
  if (!projects.has(key)) projects.set(key, project);
}

// Store display context separately so watch --json still streams the original payload.
const inheritedProject = Symbol("inheritedProject");
type WatchedEvent = AgentSmithEvent & { [inheritedProject]?: string };

export function watchProject(event: WatchedEvent): string | null {
  return projectFromEvent(event) ?? event[inheritedProject] ?? null;
}

export function filterEvents(
  events: WatchedEvent[],
  filters: EventFilters,
  projects = new Map<string, string>(),
): AgentSmithEvent[] {
  // Match rollup: use the first known project per host/session when cwd is absent.
  // Discover it before filtering or taking the tail, even for out-of-order starts.
  for (const event of events) rememberProject(event, projects);
  return events.filter((event) => {
    if (!matchesEvent(event, filters, projects)) return false;
    if (!filters.project) inheritProject(event, filters, projects);
    return true;
  });
}

function matchesEvent(event: WatchedEvent, filters: EventFilters, projects: Map<string, string>) {
  if (filters.since && event.ts < filters.since) return false;
  if (filters.tool && event.tool !== filters.tool) return false;
  return !filters.project || inheritProject(event, filters, projects) === filters.project;
}

function inheritProject(event: WatchedEvent, filters: EventFilters, projects: Map<string, string>) {
  const explicit = projectFromEvent(event);
  if (explicit) return explicit;
  event[inheritedProject] = filters.sessionProject?.(event.tool, event.session_id) ?? projects.get(sessionKey(event));
  return event[inheritedProject];
}
