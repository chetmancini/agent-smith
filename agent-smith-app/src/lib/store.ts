import fs, { appendFileSync, closeSync, fstatSync, openSync } from "node:fs";

import { type AgentSmithEvent, parseEventLine, projectFromEvent } from "./events";
import { type AgentSmithPaths, ensureMetricsLayout, hardenPrivateFile } from "./paths";

export interface EventFilters {
  tool?: string;
  project?: string;
  limit?: number;
}

export interface EventChunk {
  events: AgentSmithEvent[];
  nextOffset: number;
  skippedLines: number;
}

export function appendEvent(paths: AgentSmithPaths, event: AgentSmithEvent): void {
  ensureMetricsLayout(paths);
  appendFileSync(paths.eventsFile, `${JSON.stringify(event)}\n`, {
    mode: 0o600,
  });
  hardenPrivateFile(paths.eventsFile);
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

export function scanEvents(eventsFile: string, offset: number, visit: (event: AgentSmithEvent) => void) {
  const fd = openEvents(eventsFile);
  if (fd === null) return { nextOffset: 0, skippedLines: 0 };
  try {
    // Read to a fixed end on the same descriptor, even if rollup renames the file mid-poll.
    const size = fstatSync(fd).size;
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
  } finally {
    closeSync(fd);
  }
}

export function readAllEvents(paths: AgentSmithPaths, filters: EventFilters = {}): AgentSmithEvent[] {
  const { events } = readEventsSince(paths.eventsFile, 0);
  const filtered = filterEvents(events, filters);

  if (!filters.limit || filtered.length <= filters.limit) {
    return filtered;
  }

  return filtered.slice(-filters.limit);
}

export function sessionKey(event: AgentSmithEvent): string {
  return JSON.stringify([event.tool, event.session_id]);
}

function rememberProject(event: AgentSmithEvent, projects: Map<string, string>): void {
  const project = projectFromEvent(event);
  if (!project) return;
  const key = sessionKey(event);
  if (!projects.has(key)) projects.set(key, project);
}

// Keep only project names and resume at the last complete line from the same scan.
export function seedWatchProjects(eventsFile: string, projects: Map<string, string>): number {
  return scanEvents(eventsFile, 0, (event) => rememberProject(event, projects)).nextOffset;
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
    if (filters.tool && event.tool !== filters.tool) return false;
    const project = projects.get(sessionKey(event));
    if (project && !projectFromEvent(event)) event[inheritedProject] = project;
    return !filters.project || watchProject(event) === filters.project;
  });
}
