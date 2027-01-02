import { setTimeout as sleep } from "node:timers/promises";
import type { AgentSmithEvent } from "./events";
import { resolvePaths } from "./paths";
import { type EventFilters, filterEvents, type LogCursor, readWatchTail, scanLog } from "./store";

export interface WatchOptions extends Pick<EventFilters, "tool" | "project" | "since"> {
  tail?: number;
  pollMs?: number;
  signal?: AbortSignal;
  resume?: WatchResume;
}

// The TUI can replace the snapshot between polls. Its project index and
// cursor must always advance together with the visible history.
export interface WatchResume {
  cursor: LogCursor;
  projects: Map<string, string>;
}

export async function* watchEvents(
  paths = resolvePaths(),
  options: WatchOptions = {},
): AsyncGenerator<AgentSmithEvent> {
  let resume = options.resume;
  if (!resume) {
    const projects = new Map<string, string>();
    const { events, ...cursor } = readWatchTail(paths.eventsFile, options.tail ?? 0, options, projects);
    resume = { cursor, projects };
    yield* events;
  }

  while (!options.signal?.aborted) {
    const events: AgentSmithEvent[] = [];
    resume.cursor = scanLog(paths.eventsFile, resume.cursor, (event) => events.push(event));
    yield* filterEvents(events, options, resume.projects);

    await sleep(options.pollMs ?? 1000, undefined, {
      signal: options.signal,
    }).catch((error) => {
      if (options.signal?.aborted || error?.name === "AbortError") {
        return;
      }
      throw error;
    });
  }
}
