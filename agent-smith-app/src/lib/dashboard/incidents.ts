import type { MonitorEvent } from "./feed";

export const incidentPolicy = { windowMs: 120_000, batchSize: 16 };

export const incidentKinds = new Set([
  "session_start",
  "session_stop",
  "session_end",
  "session_error",
  "stop_failure",
  "tool_attempt",
  "tool_failure",
  "command_failure",
  "tool_success",
  "test_failure_loop",
  "test_recovered",
  "permission_granted",
  "permission_denied",
  "permission_auto_denied",
  "context_compression",
]);

export interface Outcome {
  trigger: MonitorEvent;
  reason: string;
  startedAt: number;
  resolvedAt?: number;
  retries: number;
  advisory?: boolean;
  pattern: string;
}

interface Incident {
  trigger: MonitorEvent;
  reason: string;
  stalled: boolean;
}

// Embedded in the page. Rebuild from the bounded channel in event order so
// late arrivals, buffer gaps and restart boundaries cannot leave stale state.
export function analyzeIncidents(events: MonitorEvent[], now: number, windowMs: number, historical = false) {
  const horizon = 900_000;
  const last = events[0];
  const outcomes: Outcome[] = [];
  const warnings: Incident[] = [];
  if (!last || (!historical && (last.at > now || now - last.at >= horizon))) return { outcomes, incident: undefined };
  const ended = last.kind === "session_stop" || last.kind === "session_end";
  const run: MonitorEvent[] = [];
  for (const e of events) {
    if (e.kind === "session_start" || (!historical && now - e.at >= horizon + windowMs)) break;
    if (e.kind === "session_stop" || e.kind === "session_end") {
      if (ended && !run.length) continue;
      break;
    }
    run.push(e);
  }

  function record(first: MonitorEvent, trigger: MonitorEvent, reason: string): Outcome {
    const result = { startedAt: first.at, trigger, reason, pattern: reason, retries: 0 };
    outcomes.push(result);
    return result;
  }

  function flag({ trigger, reason }: Pick<Outcome, "trigger" | "reason">, canStall = false, terminalError = false) {
    if (historical || (ended && !terminalError)) return;
    const stalled = now - last.at >= windowMs;
    if (stalled && !canStall) return;
    if (!canStall && now - trigger.at >= windowMs) return;
    warnings.push({ trigger, reason, stalled });
  }

  for (const hits of Map.groupBy(run.reverse(), (e) => e.project).values()) {
    type Burst = { outcome: Outcome; pending: Set<string>; failures: number; operation: string; signature?: number };
    type Failure = { event: MonitorEvent; key: string; retries: number };
    const active = new Map<string, Burst>();
    const calls = new Map<number, MonitorEvent>();
    const latestCalls = new Map<string, Map<string, number>>();
    const attempts = new Map<string, number>();
    // At most two ungrouped failures remain after each event.
    let recent: Failure[] = [];
    let test: Outcome | undefined;
    const denials = new Map<string, { first: MonitorEvent; last: MonitorEvent; count: number; outcome?: Outcome }>();
    let compaction: MonitorEvent | undefined;
    let compactCount = 0;
    let advisory: Outcome | undefined;
    let previous: MonitorEvent | undefined;
    let terminal = last;

    function operationOf(e: MonitorEvent) {
      return e.operation || (e.kind === "command_failure" ? "Bash" : "");
    }
    const keyOf = (e: MonitorEvent) => `${operationOf(e)}:${e.target ?? 0}`;

    function match(e: MonitorEvent) {
      if (!e.operation) return;
      const targets = latestCalls.get(e.operation);
      // Codex omits inputs on attempts. Attribute a possible retry only when
      // one target is outstanding. Never use this inference for a success.
      if (!e.call && !e.target && e.kind === "tool_attempt" && targets?.size) {
        return targets.size === 1 ? targets.keys().next().value : undefined;
      }
      if (!e.call) return keyOf(e);
      const failed = calls.get(e.call);
      if (!failed || operationOf(failed) !== e.operation || (e.target && failed.target !== e.target)) return;
      const key = keyOf(failed);
      if (targets?.get(key) === e.call) return key;
    }

    function fail(e: MonitorEvent) {
      const key = keyOf(e);
      if (e.call && calls.has(e.call)) {
        if (e === last) terminal = calls.get(e.call) ?? last;
        return;
      }
      // Older shell hooks can emit adjacent Bash records without an ID.
      if (
        !e.call &&
        e.kind === "command_failure" &&
        previous?.kind === "tool_failure" &&
        !previous.call &&
        previous.operation.toLowerCase() === "bash" &&
        previous.at === e.at &&
        previous.seq + 1 === e.seq
      ) {
        if (e === last) terminal = previous;
        return;
      }
      if (e.call) calls.set(e.call, e);
      const tool = operationOf(e);
      const targets = latestCalls.get(tool) ?? new Map<string, number>();
      targets.set(key, e.call ?? 0);
      latestCalls.set(tool, targets);
      let burst = active.get(key);
      // A lone failure after a quiet interval must earn a new warning.
      if (burst && e.at - burst.outcome.trigger.at > windowMs) {
        for (const pending of burst.pending) active.delete(pending);
        burst = undefined;
      }
      if (!burst) {
        recent = recent.filter((f) => e.at - f.event.at <= windowMs);
        const duplicate =
          operationOf(e) && e.signature && recent.find((f) => f.key === key && f.event.signature === e.signature);
        const failure = { event: e, key, retries: 0 };
        recent.push(failure);
        if (!duplicate && recent.length < 3) return;
        const members = duplicate ? recent.filter((f) => f.key === key) : recent;
        recent = duplicate ? recent.filter((f) => f.key !== key) : [];
        const operation = members.every((f) => operationOf(f.event) === tool) ? tool : "";
        const outcome = record(members[0].event, e, operation ? `Tool failures · ${operation}` : "Tool failures");
        const pending = new Set(members.map((f) => f.key));
        burst = {
          outcome,
          pending,
          failures: members.length - 1,
          operation,
          signature:
            pending.size === 1 && members.every((f) => f.event.signature === e.signature) ? e.signature : undefined,
        };
        for (const f of members) {
          active.set(f.key, burst);
          outcome.retries += f.retries;
        }
      }
      burst.failures++;
      if (e.signature !== burst.signature) burst.signature = undefined;
      const operation = burst.operation;
      burst.outcome.trigger = e;
      burst.outcome.reason = operation
        ? `${burst.failures} ${burst.signature ? "identical " : ""}${operation} failures`
        : `${burst.failures} failed calls`;
    }

    for (const e of hits) {
      switch (e.kind) {
        case "tool_attempt": {
          if (e.operation) attempts.set(e.operation, e.at);
          const key = match(e);
          if (!key) break;
          const burst = active.get(key);
          if (burst) burst.outcome.retries++;
          else {
            const candidate = recent.find((f) => f.key === key);
            if (candidate) candidate.retries++;
          }
          break;
        }
        case "tool_failure":
        case "command_failure":
          fail(e);
          break;
        case "tool_success": {
          const key = match(e);
          if (!key) break;
          latestCalls.get(e.operation)?.delete(key);
          recent = recent.filter((f) => f.key !== key);
          const burst = active.get(key);
          if (burst) {
            active.delete(key);
            burst.pending.delete(key);
            if (!burst.pending.size) burst.outcome.resolvedAt = e.at;
          }
          break;
        }
        case "test_failure_loop":
          test ??= record(e, e, "Test failure loop");
          test.trigger = e;
          break;
        case "test_recovered":
          if (test) test.resolvedAt = e.at;
          test = undefined;
          break;
        case "permission_denied":
        case "permission_auto_denied": {
          const denial = denials.get(e.operation);
          if (!denial || e.at - denial.last.at > windowMs) {
            denials.set(e.operation, { first: e, last: e, count: 1 });
            break;
          }
          denial.last = e;
          denial.count++;
          denial.outcome ??= record(
            denial.first,
            e,
            e.operation ? `Permission denials · ${e.operation}` : "Permission denials",
          );
          denial.outcome.trigger = e;
          denial.outcome.reason = `${denial.count} permission denials`;
          break;
        }
        case "permission_granted": {
          const denied = denials.get(e.operation)?.outcome;
          if (denied) denied.resolvedAt = e.at;
          denials.delete(e.operation);
          break;
        }
        case "context_compression":
          if (e.compactionStart) break;
          compactCount = compaction && e.at - compaction.at <= windowMs ? compactCount + 1 : 1;
          if (historical && compaction && compactCount >= 2) {
            if (compactCount === 2) advisory = record(compaction, e, "");
            if (advisory) {
              advisory.advisory = true;
              advisory.trigger = e;
              advisory.reason = `${compactCount} context compactions`;
            }
          }
          compaction = e;
          break;
        case "session_error":
        case "stop_failure":
          flag(record(e, e, e.kind === "session_error" ? "Session error" : "Stop failure"), false, true);
          break;
      }
      previous = e;
    }
    for (const { outcome } of new Set(active.values())) {
      const reason = outcome.reason + (outcome.retries ? " · possible retries" : "");
      const attempt = (attempts.get(operationOf(terminal)) ?? -Infinity) >= terminal.at - windowMs;
      flag({ trigger: outcome.trigger, reason }, attempt && terminal === outcome.trigger);
    }
    if (test)
      flag(test, terminal === test.trigger && [...attempts.values()].some((at) => at >= terminal.at - windowMs));
    for (const { outcome } of denials.values()) if (outcome) flag(outcome);
    if (compaction && compactCount >= 2) flag({ trigger: compaction, reason: `${compactCount} context compactions` });
  }
  const incident = warnings.sort((a, b) => b.trigger.at - a.trigger.at || b.trigger.seq - a.trigger.seq)[0];
  return {
    incident,
    outcomes: historical ? outcomes : outcomes.filter((item) => now - (item.resolvedAt ?? item.trigger.at) < horizon),
  };
}
