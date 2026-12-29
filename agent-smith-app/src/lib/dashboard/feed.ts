export const monitorCapacity = 2048;

export interface MonitorEvent {
  seq: number;
  call?: number; // Opaque first sequence of a failed invocation, zero when unknown.
  compactionStart?: boolean; // Older OpenCode plugins recorded both lifecycle phases.
  id: number;
  agent: string;
  project: string;
  at: number;
  kind: string;
  operation: string;
}

// Both functions are embedded in the browser. Keep them free of runtime imports.
export function channels(history: MonitorEvent[], now: number, selected?: number) {
  const latest = (a: MonitorEvent, b: MonitorEvent) => b.at - a.at || b.seq - a.seq;
  const groups = Map.groupBy(history, (hit) => hit.id);
  const pinned = selected === undefined ? undefined : groups.get(selected);
  const bins = Array<number>(60).fill(0);
  for (const hit of pinned ?? history) {
    const age = Math.floor(now / 1000) - Math.floor(hit.at / 1000);
    if (age >= 0 && age < bins.length && hit.at <= now) bins[bins.length - 1 - age]++;
  }
  const windowMs = 120_000;
  const horizon = 900_000;
  const boundaries = new Set(["session_start", "session_stop", "session_end"]);
  type Incident = { trigger: MonitorEvent; reason: string; stalled: boolean };
  // Scan backwards through the current run. A quiet channel alone says
  // nothing about progress, especially on hosts with only lifecycle hooks.
  function diagnose(events: MonitorEvent[]): Incident | undefined {
    const last = events[0];
    if (last.at > now || now - last.at >= horizon || boundaries.has(last.kind)) return;
    const calls = new Map<number, MonitorEvent>();
    const denials: MonitorEvent[] = [];
    const compactions: MonitorEvent[] = [];
    let loop: MonitorEvent | undefined;
    let attempted = false;
    let recovered = false;
    let granted = false;
    let latestFailure = last;
    for (const [index, event] of events.entries()) {
      if (last.at - event.at > windowMs || boundaries.has(event.kind)) break;
      if (event.project !== last.project) continue;
      switch (event.kind) {
        case "test_recovered":
        case "tool_success":
          recovered = true;
          break;
        case "permission_granted":
          granted = true;
          break;
        case "tool_attempt":
          if (!recovered) attempted = true;
          break;
        case "tool_failure":
        case "command_failure": {
          if (recovered) break;
          // Older shell hooks can emit adjacent Bash records without an ID.
          const prior = events[index + 1];
          const paired =
            event.kind === "command_failure" &&
            !event.call &&
            prior?.kind === "tool_failure" &&
            !prior.call &&
            prior.operation.toLowerCase() === "bash" &&
            prior.project === event.project &&
            prior.at === event.at &&
            prior.seq + 1 === event.seq;
          // Replay keeps the first record for a paired failure.
          if (paired) {
            if (event === last) latestFailure = prior;
          } else calls.set(event.call || event.seq, event);
          break;
        }
        case "permission_denied":
        case "permission_auto_denied":
          if (!granted) denials.push(event);
          break;
        case "test_failure_loop":
          if (!recovered) loop ??= event;
          break;
        case "context_compression":
          if (!event.compactionStart) compactions.push(event);
          break;
      }
    }
    const candidates: Incident[] = [];
    function flag(trigger: MonitorEvent, reason: string, canStall = false) {
      const terminal = trigger === latestFailure || (!!last.call && last.call === trigger.call);
      const stalled = now - last.at >= windowMs;
      if (stalled && !(canStall && attempted && terminal)) return;
      if (!terminal && now - trigger.at >= windowMs) return;
      candidates.push({ trigger, reason, stalled });
    }
    if (loop) flag(loop, "Test failure loop", true);
    if (calls.size >= 3) {
      const failures = [...calls.values()].sort(latest);
      const operation = failures[0].operation;
      const sameTool = operation && failures.every((f) => f.operation === operation);
      const retry =
        sameTool &&
        events.some(
          (event) =>
            event.kind === "tool_attempt" &&
            event.project === last.project &&
            event.operation === operation &&
            latest(event, failures[0]) > 0 &&
            latest(event, failures[failures.length - 1]) < 0,
        );
      const reason = sameTool ? `${failures.length} ${operation} failures` : `${failures.length} failed calls`;
      flag(failures[0], retry ? `${reason} · possible retries` : reason, true);
    }
    if (denials.length >= 2) flag(denials[0], `${denials.length} permission denials`);
    if (compactions.length >= 2) flag(compactions[0], `${compactions.length} context compactions`);
    return candidates.sort((a, b) => latest(a.trigger, b.trigger))[0];
  }
  const rows = Array.from(groups.values(), (events) => {
    const last = events.sort(latest)[0];
    const ended = last.kind === "session_stop" || last.kind === "session_end";
    const active = !ended && last.at <= now && now - last.at < windowMs;
    const incident = diagnose(events);
    let state = active ? "Working" : "Idle";
    if (ended) state = last.kind === "session_stop" ? "Stopped" : "Ended";
    if (active && last.kind === "tool_attempt" && last.operation) state = last.operation;
    if (incident) state = incident.stalled ? "Stalled?" : "Struggling";
    return { id: last.id, last, active, state, events, incident };
  }).sort(
    (a, b) =>
      Number(b.active) - Number(a.active) || Number(!!b.incident) - Number(!!a.incident) || latest(a.last, b.last),
  );
  const count = rows.filter((row) => row.active).length;
  const incidents = rows.flatMap((row) => row.incident ?? []).sort((a, b) => latest(a.trigger, b.trigger));
  const visible = rows.slice(0, Math.max(5, count + incidents.filter((i) => i.stalled).length));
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
  const stations = visible.map(({ events, ...row }) => {
    const marks = new Map<number, number>();
    for (const event of events) {
      const bin = Math.floor((now - event.at) / 10000);
      if (bin >= 0 && bin < 90) marks.set(bin, (marks.get(bin) ?? 0) + 1);
    }
    return { ...row, marks };
  });
  return { now, count, incidents, bins, rows: stations, tape, selected: focus?.id };
}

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
