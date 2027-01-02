import type { MonitorEvent } from "./feed";
import type { analyzeIncidents, Outcome } from "./incidents";
import type { Summary } from "./model";

// Each batch contains complete sessions, in replay order. Split on run
// boundaries before filtering projects so a stop cannot be filtered away.
export function createHistory(analyze: typeof analyzeIncidents) {
  function collect(events: MonitorEvent[], from: string, project: string) {
    const start = from ? Date.parse(from) : -Infinity;
    const result: Outcome[] = [];
    let run: MonitorEvent[] = [];
    function finish() {
      if (!run.length) return;
      for (const outcome of analyze(run.reverse(), 0, 120_000, true).outcomes) result.push(outcome);
      run = [];
    }
    for (const event of events) {
      if (event.kind === "session_start" || event.kind === "session_stop" || event.kind === "session_end") {
        finish();
      } else if (event.at >= start && (!project || project === event.project)) {
        run.push(event);
      }
    }
    finish();
    return result;
  }

  // Keep only reduced outcomes for the active view, never the session tapes.
  type Batch = { tag: string; rows: Outcome[] };
  let cache = new Map<string, Batch>();

  async function load(
    report: Summary,
    generated: string,
    project: string,
    signal: AbortSignal,
    request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  ) {
    const compressions = new Map<number, number>();
    const single = new Set<number>();
    for (const day of report.activity) {
      const { session_error, stop_failure, test_failure_loop } = day.recorded;
      if (session_error || stop_failure || test_failure_loop) single.add(day.id);
      if (day.compressions) compressions.set(day.id, (compressions.get(day.id) ?? 0) + day.compressions);
    }
    const ids = report.sessions
      .filter((s) => s.issues >= 2 || single.has(s.name) || (compressions.get(s.name) ?? 0) >= 2)
      .map((s) => s.name)
      .sort((a, b) => a - b);
    const next = new Map<string, Batch>();
    const rows: Outcome[] = [];
    for (let i = 0; i < ids.length; i += 16) {
      const batch = ids.slice(i, i + 16);
      const key = JSON.stringify([report.from, project, batch]);
      const previous = cache.get(key);
      const response = await request("incidents", {
        headers: {
          "X-Smith-Snapshot": generated,
          "X-Smith-Sessions": batch.join(","),
          ...(previous ? { "If-None-Match": previous.tag } : {}),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      if (response.status === 304 && previous) {
        next.set(key, previous);
        for (const item of previous.rows) rows.push(item);
        continue;
      }
      if (!response.ok)
        throw Error(response.status === 409 ? "The report changed." : "Incident history is unavailable.");
      const sessions: MonitorEvent[][] = await response.json();
      if (sessions.length !== batch.length) throw Error("Incomplete incident history.");
      const start = rows.length;
      for (const [index, events] of sessions.entries()) {
        if (!Array.isArray(events) || events.some((e) => e.id !== batch[index]))
          throw Error("Invalid incident history.");
        for (const outcome of collect(events, report.from, project)) rows.push(outcome);
      }
      const tag = response.headers.get("ETag");
      if (tag) next.set(key, { tag, rows: rows.slice(start) });
    }
    if (!signal.aborted) cache = next;
    return rows.sort(
      (a, b) => b.trigger.at - a.trigger.at || b.trigger.id - a.trigger.id || b.trigger.seq - a.trigger.seq,
    );
  }
  return { load, collect, clear: () => cache.clear() };
}
