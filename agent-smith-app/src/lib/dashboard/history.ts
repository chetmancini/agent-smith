import type { MonitorEvent } from "./feed";
import { type analyzeIncidents, incidentPolicy, type Outcome } from "./incidents";
import type { Summary } from "./model";

// Each batch contains complete sessions, in replay order. Split on run
// boundaries before filtering projects so a stop cannot be filtered away.
export function createHistory(analyze: typeof analyzeIncidents, { windowMs, batchSize } = incidentPolicy) {
  function collect(events: MonitorEvent[], from: string, project: string) {
    const start = from ? Date.parse(from) : -Infinity;
    const result: Outcome[] = [];
    let run: MonitorEvent[] = [];
    function finish() {
      if (!run.length) return;
      for (const outcome of analyze(run.reverse(), 0, windowMs, true).outcomes) result.push(outcome);
      run = [];
    }
    for (const event of events) {
      if (event.runStart) finish();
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
    signal.throwIfAborted();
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
    // Publish completed batches as we go. A replacement load owns a fresh
    // map so late responses can only update their own, detached cache.
    const next = new Map<string, Batch>();
    const pending: { batch: number[]; key: string }[] = [];
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const key = JSON.stringify([report.from, project, batch]);
      const previous = cache.get(key);
      if (previous) next.set(key, previous);
      pending.push({ batch, key });
    }
    cache = next;
    // A busy first session can change on every snapshot. Fetch unseen
    // sessions first, then validate every retained batch against this report.
    pending.sort((a, b) => Number(next.has(a.key)) - Number(next.has(b.key)));
    const rows: Outcome[] = [];
    for (const { batch, key } of pending) {
      const previous = next.get(key);
      const response = await request("incidents", {
        headers: {
          "X-Smith-Snapshot": generated,
          "X-Smith-Sessions": batch.join(","),
          ...(previous ? { "If-None-Match": previous.tag } : {}),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      signal.throwIfAborted();
      if (response.status === 304 && previous) {
        for (const item of previous.rows) rows.push(item);
        continue;
      }
      if (!response.ok)
        throw Error(response.status === 409 ? "The report changed." : "Incident history is unavailable.");
      const sessions: MonitorEvent[][] = await response.json();
      signal.throwIfAborted();
      if (sessions.length !== batch.length) throw Error("Incomplete incident history.");
      const start = rows.length;
      for (const [index, events] of sessions.entries()) {
        if (!Array.isArray(events) || events.some((e) => e.id !== batch[index]))
          throw Error("Invalid incident history.");
        for (const outcome of collect(events, report.from, project)) rows.push(outcome);
      }
      const tag = response.headers.get("ETag");
      if (tag) next.set(key, { tag, rows: rows.slice(start) });
      else next.delete(key);
    }
    return rows.sort(
      (a, b) => b.trigger.at - a.trigger.at || b.trigger.id - a.trigger.id || b.trigger.seq - a.trigger.seq,
    );
  }
  // Only compare public labels across sessions. Call, target and signature
  // numbers belong to one session and can mean something else in the next.
  function patterns(rows: Outcome[], activity: Pick<Summary["activity"][number], "tool" | "project" | "id">[]) {
    const groups = new Map<string, { label: string; agent: string; project: string; items: Outcome[] }>();
    const affected = new Set<number>();
    for (const item of rows) {
      if (item.advisory) continue;
      const { agent, project, id } = item.trigger;
      const key = JSON.stringify([agent, project, item.pattern.toLowerCase()]);
      let group = groups.get(key);
      if (!group) {
        group = { label: item.pattern, agent, project, items: [] };
        groups.set(key, group);
      }
      group.items.push(item);
      affected.add(id);
    }
    if (!groups.size) return { ranked: [], affected: 0, recurring: 0 };
    const sessions = new Map<string, Set<number>>();
    for (const row of activity) {
      const key = JSON.stringify([row.tool, row.project ?? ""]);
      let ids = sessions.get(key);
      if (!ids) {
        ids = new Set();
        sessions.set(key, ids);
      }
      ids.add(row.id);
    }
    const ranked = [...groups].map(([key, group]) => {
      const times: number[] = [];
      let retries = 0;
      const ids = new Set<number>();
      for (const item of group.items) {
        ids.add(item.trigger.id);
        retries += item.retries;
        if (item.resolvedAt !== undefined) times.push(item.resolvedAt - item.startedAt);
      }
      times.sort((a, b) => a - b);
      const mid = Math.floor(times.length / 2);
      const median = times.length ? (times[mid] + times[Math.floor((times.length - 1) / 2)]) / 2 : null;
      const total = sessions.get(JSON.stringify([group.agent, group.project]))?.size ?? 0;
      return { ...group, key, affected: ids.size, total, retries, recovered: times.length, median };
    });
    ranked.sort(
      (a, b) =>
        b.affected - a.affected || b.items.length - a.items.length || b.items[0].trigger.at - a.items[0].trigger.at,
    );
    return { ranked, affected: affected.size, recurring: ranked.filter((g) => g.affected > 1).length };
  }
  function clear() {
    cache = new Map();
  }
  return { load, collect, patterns, clear };
}
