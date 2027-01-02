import { analyzeIncidents, incidentPolicy } from "./incidents";
export const monitorCapacity = 2048;

export interface MonitorEvent {
  seq: number;
  call?: number; // Opaque failed invocation, also referenced by explicit recovery.
  target?: number; // Same command or file within this channel and project.
  signature?: number; // Matching failure evidence. Private values never leave the server.
  compactionStart?: boolean; // Older OpenCode plugins recorded both lifecycle phases.
  runStart?: boolean; // A filtered lifecycle event separated this hit from the preceding run.
  id: number;
  agent: string;
  project: string;
  at: number;
  kind: string;
  operation: string;
}

// Inject the detector when embedding the live page.
export function createChannels(diagnose: typeof analyzeIncidents, windowMs: number) {
  return function channels(history: MonitorEvent[], now: number, selected?: number) {
    const latest = (a: MonitorEvent, b: MonitorEvent) => b.at - a.at || b.seq - a.seq;
    const groups = Map.groupBy(history, (hit) => hit.id);
    const pinned = selected === undefined ? undefined : groups.get(selected);
    const bins = Array<number>(60).fill(0);
    for (const hit of pinned ?? history) {
      const age = Math.floor(now / 1000) - Math.floor(hit.at / 1000);
      if (age >= 0 && age < bins.length && hit.at <= now) bins[bins.length - 1 - age]++;
    }
    const rows = Array.from(groups.values(), (events) => {
      const last = events.sort(latest)[0];
      const ended = last.kind === "session_stop" || last.kind === "session_end";
      const active = !ended && last.at <= now && now - last.at < windowMs;
      const { incident, outcomes } = diagnose(events, now, windowMs);
      let state = active ? "Working" : "Idle";
      if (ended) state = last.kind === "session_stop" ? "Stopped" : "Ended";
      if (active && last.kind === "tool_attempt" && last.operation) state = last.operation;
      if (incident && !ended) state = incident.stalled ? "Stalled?" : "Struggling";
      return { id: last.id, last, active, state, events, incident, outcomes };
    }).sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || Number(!!b.incident) - Number(!!a.incident) || latest(a.last, b.last),
    );
    const count = rows.filter((row) => row.active).length;
    const incidents = rows.flatMap((row) => row.incident ?? []).sort((a, b) => latest(a.trigger, b.trigger));
    const outcomes = rows
      .flatMap((row) => row.outcomes)
      .sort(
        (a, b) =>
          Number(a.resolvedAt !== undefined) - Number(b.resolvedAt !== undefined) || latest(a.trigger, b.trigger),
      );
    const visible = rows.slice(0, Math.max(5, count + rows.filter((row) => !row.active && row.incident).length));
    const focus = rows.find((row) => row.id === selected);
    if (focus) {
      const index = visible.indexOf(focus);
      if (index >= 0) visible.splice(index, 1);
      visible.unshift(focus);
    }
    const tape = pinned
      ? pinned.slice(0, 6)
      : visible
          .flatMap((row) => row.events.slice(0, 6))
          .sort(latest)
          .slice(0, 6);
    const stations = visible.map(({ events, outcomes: _outcomes, ...row }) => {
      const marks = new Map<number, number>();
      for (const event of events) {
        const bin = Math.floor((now - event.at) / 10000);
        if (bin >= 0 && bin < 90) marks.set(bin, (marks.get(bin) ?? 0) + 1);
      }
      return { ...row, marks };
    });
    return { now, count, incidents, outcomes, bins, rows: stations, tape, selected: focus?.id };
  };
}
export const channels = createChannels(analyzeIncidents, incidentPolicy.windowMs);

// A gap invalidates history. Initial loads, reconnects and delayed batches
// hydrate the view without replaying traffic as fresh activity.
export function createFeed(read: typeof channels, capacity: number) {
  let history: MonitorEvent[] = [];
  let selected: number | undefined;
  let lastPoll: number | undefined;
  const cursor = () => history.at(-1)?.seq ?? 0;
  function snapshot(now: number) {
    const data = read(history, now, selected);
    selected = data.selected;
    return data;
  }
  return {
    cursor,
    selectedEvents(id = selected) {
      return history.filter((hit) => hit.id === id).sort((a, b) => a.at - b.at || a.seq - b.seq);
    },
    reset(now: number) {
      history = [];
      selected = undefined;
      lastPoll = undefined;
      return snapshot(now);
    },
    disconnect() {
      lastPoll = undefined;
    },
    select(id: number | undefined, now: number) {
      selected = selected === id ? undefined : id;
      return snapshot(now);
    },
    receive(batch: MonitorEvent[], now: number) {
      const gap = batch.length > 0 && batch[0].seq !== cursor() + 1;
      if (gap) {
        history = [];
        selected = undefined;
      }
      if (batch.length) history = history.concat(batch).slice(-capacity);
      const fresh = new Set<number>();
      if (!gap && lastPoll !== undefined && now - lastPoll < 3500) {
        for (const event of batch) {
          if (event.at <= now && now - event.at < 15000) fresh.add(event.seq);
        }
      }
      lastPoll = now;
      return { data: snapshot(now), fresh };
    },
  };
}
