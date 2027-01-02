import { eventSnippet, type AgentSmithEvent } from "./events";
import { type AgentSmithPaths, resolvePaths } from "./paths";
import { type SessionSummary, sessionSignals, sessionCounters, attentionCounters } from "./session";
import { signalByEvent } from "./signals";
import { readWatchTail, sessionKey, watchProject } from "./store";
import { createTerminalTheme, type TerminalTheme } from "./terminal-theme";
import type { WatchOptions, WatchResume } from "./watch-stream";
export { watchEvents, type WatchOptions } from "./watch-stream";

export interface WatchSessionSummary extends SessionSummary {
  lastTs: string | null;
  lastEventType: string | null;
}

interface SessionWatchState extends Omit<WatchSessionSummary, "status"> {
  active: boolean;
}

export interface WatchGroupSummary {
  name: string;
  events: number;
  sessions: number;
  activeSessions: number;
  attentionSessions: number;
}

export interface WatchStatusBreakdown {
  active: number;
  attention: number;
  completed: number;
}

export interface WatchDashboardSnapshot {
  totalEvents: number;
  totalSessions: number;
  activeSessions: number;
  completedSessions: number;
  attentionSessions: number;
  failureEvents: number;
  denialEvents: number;
  clarificationEvents: number;
  testLoopEvents: number;
  compressionEvents: number;
  lastUpdatedAt: string | null;
  statusBreakdown: WatchStatusBreakdown;
  activeSessionRows: WatchSessionSummary[];
  historicalSessionRows: WatchSessionSummary[];
  toolSummary: WatchGroupSummary[];
  projectSummary: WatchGroupSummary[];
  recentEvents: string[];
  recentEventTypes: string[];
  eventRateBuckets: number[];
}

export interface WatchDashboardState {
  sessions: Map<string, SessionWatchState>;
  totalEvents: number;
  lastUpdatedAt: string | null;
  recentEvents: { kind: string; text: string }[];
  eventTimestamps: number[];
  eventTimestampStart: number;
}

export interface WatchDashboardSeed extends WatchResume {
  state: WatchDashboardState;
}

const eventRateWindowMs = 20 * 60 * 1000;
const eventRateBucketCount = 15;
const eventRateBucketDurationMs = 60_000;
const eventTimestampCompactThreshold = 256;

export function eventTone(eventType: string) {
  if (eventType === "session_start") return "success";
  const signal = signalByEvent[eventType];
  return signal ? sessionSignals[signal].tone : "info";
}

export function formatWatchedEvent(event: AgentSmithEvent, theme: TerminalTheme = createTerminalTheme()): string {
  const project = watchProject(event) ?? "-";
  const snippet = eventSnippet(event);
  const time = theme.muted(event.ts.slice(11, 19));
  const session = theme.muted(event.session_id.slice(0, 8));
  const suffix = snippet.length > 0 ? ` ${snippet}` : "";

  return `${time} ${theme.accent(event.tool.padEnd(8))} ${project.padEnd(18)} ${theme.tone(event.event_type.padEnd(20), eventTone(event.event_type))} ${session}${suffix}`;
}

function createInitialSessionState(event: AgentSmithEvent): SessionWatchState {
  return {
    sessionId: event.session_id,
    tool: event.tool,
    project: watchProject(event),
    startedAt: null,
    endedAt: null,
    durationSeconds: null,
    stopReason: null,
    active: false,
    eventCount: 0,
    failureCount: 0,
    denialCount: 0,
    clarificationCount: 0,
    testLoopCount: 0,
    compressionCount: 0,
    lastTs: null,
    lastEventType: null,
    lastSnippet: null,
  };
}

export function formatWatchDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) {
    return "-";
  }

  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes}m` : `${minutes}m${remainder}s`;
}

function sessionNeedsAttention(session: SessionWatchState): boolean {
  return attentionCounters.some(({ count }) => session[count] > 0);
}

function resolveSessionStatus(session: SessionWatchState): WatchSessionSummary["status"] {
  if (session.active) {
    return sessionNeedsAttention(session) ? "active-attention" : "active";
  }

  return sessionNeedsAttention(session) ? "attention" : "completed";
}

function truncate(text: string, limit = 80): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function summarizeGroups(
  sessions: SessionWatchState[],
  selectName: (session: SessionWatchState) => string,
): WatchGroupSummary[] {
  const groups = new Map<string, WatchGroupSummary>();

  for (const session of sessions) {
    const name = selectName(session);
    const summary = groups.get(name) ?? {
      name,
      events: 0,
      sessions: 0,
      activeSessions: 0,
      attentionSessions: 0,
    };

    summary.events += session.eventCount;
    summary.sessions += 1;
    if (session.active) {
      summary.activeSessions += 1;
    }
    if (sessionNeedsAttention(session)) {
      summary.attentionSessions += 1;
    }

    groups.set(name, summary);
  }

  return [...groups.values()].sort((left, right) => {
    return right.events - left.events || right.sessions - left.sessions || left.name.localeCompare(right.name);
  });
}

function formatDashboardRecentEvent(event: AgentSmithEvent, session: SessionWatchState, snippet: string): string {
  const project = watchProject(event) ?? session.project ?? "-";
  const suffix = snippet.length > 0 ? ` ${truncate(snippet, 64)}` : "";
  return `${event.ts.slice(11, 19)} ${event.tool.padEnd(8)} ${project.padEnd(16)} ${event.event_type}${suffix}`;
}

export function createWatchDashboardState(): WatchDashboardState {
  return {
    sessions: new Map<string, SessionWatchState>(),
    totalEvents: 0,
    lastUpdatedAt: null,
    recentEvents: [],
    eventTimestamps: [],
    eventTimestampStart: 0,
  };
}

function compactEventTimestampQueue(state: WatchDashboardState): void {
  if (state.eventTimestampStart === 0) {
    return;
  }

  if (state.eventTimestampStart >= state.eventTimestamps.length) {
    state.eventTimestamps = [];
    state.eventTimestampStart = 0;
    return;
  }

  if (
    state.eventTimestampStart >= eventTimestampCompactThreshold &&
    state.eventTimestampStart * 2 >= state.eventTimestamps.length
  ) {
    state.eventTimestamps = state.eventTimestamps.slice(state.eventTimestampStart);
    state.eventTimestampStart = 0;
  }
}

// Keep the ingest path O(1) by evicting from the queue head and only compacting occasionally.
function pruneEventTimestamps(state: WatchDashboardState, now: number): number {
  const cutoff = now - eventRateWindowMs;

  while (
    state.eventTimestampStart < state.eventTimestamps.length &&
    state.eventTimestamps[state.eventTimestampStart] < cutoff
  ) {
    state.eventTimestampStart += 1;
  }

  compactEventTimestampQueue(state);
  return cutoff;
}

function recordEventTimestamp(state: WatchDashboardState, eventEpoch: number, now = Date.now()): void {
  const cutoff = pruneEventTimestamps(state, now);
  if (eventEpoch >= cutoff) {
    state.eventTimestamps.push(eventEpoch);
  }
}

function updateSession(sessions: Map<string, SessionWatchState>, event: AgentSmithEvent) {
  const key = sessionKey(event);
  const session = sessions.get(key) ?? createInitialSessionState(event);
  const wasActive = session.active;
  const snippet = eventSnippet(event);

  session.project ??= watchProject(event);
  session.lastTs = event.ts;
  session.lastEventType = event.event_type;
  session.eventCount += 1;

  const stopped = event.event_type === "session_stop" || event.event_type === "session_end";
  if (event.event_type === "session_start") {
    session.startedAt ??= event.ts;
    session.active = true;
    session.endedAt = null;
    session.durationSeconds = null;
    session.stopReason = null;
  } else if (stopped) {
    session.active = false;
    session.endedAt = event.ts;
    session.durationSeconds =
      typeof event.metadata.duration_seconds === "number" ? event.metadata.duration_seconds : session.durationSeconds;
    const reason = event.metadata.stop_reason ?? event.metadata.reason;
    if (typeof reason === "string") session.stopReason = reason;
  } else if (!session.startedAt) {
    session.startedAt = event.ts;
  }

  const signal = signalByEvent[event.event_type];
  const counter = signal && sessionSignals[signal];
  if (counter) session[counter.count]++;

  if (snippet.length > 0 && (!stopped || !session.lastSnippet)) {
    session.lastSnippet = snippet;
  }

  sessions.set(key, session);
  return {
    session,
    counter,
    detail: snippet || event.event_type,
    activeChange: Number(session.active) - Number(wasActive),
  };
}

export function applyEventToWatchDashboardState(state: WatchDashboardState, event: AgentSmithEvent): void {
  const { session, detail } = updateSession(state.sessions, event);
  state.totalEvents += 1;
  state.lastUpdatedAt = event.ts;
  state.recentEvents.unshift({ kind: event.event_type, text: formatDashboardRecentEvent(event, session, detail) });
  if (state.recentEvents.length > 24) state.recentEvents.pop();

  const eventEpoch = new Date(event.ts).getTime();
  recordEventTimestamp(state, eventEpoch);
}

export function buildWatchDashboardState(
  paths: AgentSmithPaths = resolvePaths(),
  options: Pick<WatchOptions, "tool" | "project" | "tail"> = {},
): WatchDashboardState {
  return buildWatchDashboardSeed(paths, options).state;
}

export function buildWatchDashboardSeed(
  paths: AgentSmithPaths = resolvePaths(),
  options: Pick<WatchOptions, "tool" | "project" | "tail"> = {},
): WatchDashboardSeed {
  const state = createWatchDashboardState();
  const projects = new Map<string, string>();
  const { events, ...cursor } = readWatchTail(paths.eventsFile, options.tail || Infinity, options, projects);
  for (const event of events) applyEventToWatchDashboardState(state, event);
  return { state, projects, cursor };
}

export function snapshotWatchDashboard(
  state: WatchDashboardState,
  options: { activeLimit?: number; historyLimit?: number; groupLimit?: number } = {},
): WatchDashboardSnapshot {
  const sessions = [...state.sessions.values()];
  const sessionRows: WatchSessionSummary[] = sessions.map((session) => {
    const { active: _active, ...row } = session;
    return { ...row, status: resolveSessionStatus(session) };
  });

  const byRecent = (left: WatchSessionSummary, right: WatchSessionSummary) => {
    const leftTs = left.lastTs ?? "";
    const rightTs = right.lastTs ?? "";
    return rightTs.localeCompare(leftTs) || left.sessionId.localeCompare(right.sessionId);
  };

  const activeSessionRows = sessionRows
    .filter((session) => session.status === "active" || session.status === "active-attention")
    .sort((left, right) => {
      const leftAttention = left.status === "active-attention" ? 1 : 0;
      const rightAttention = right.status === "active-attention" ? 1 : 0;
      return rightAttention - leftAttention || byRecent(left, right);
    })
    .slice(0, options.activeLimit ?? 8);

  const historicalSessionRows = sessionRows
    .filter((session) => session.status === "attention" || session.status === "completed")
    .sort(byRecent)
    .slice(0, options.historyLimit ?? 12);

  const activeSessions = sessionRows.filter(
    (session) => session.status === "active" || session.status === "active-attention",
  ).length;
  const attentionSessions = sessionRows.filter(
    (session) => session.status === "active-attention" || session.status === "attention",
  ).length;
  const completedSessions = sessionRows.length - activeSessions;

  const now = Date.now();
  pruneEventTimestamps(state, now);
  const eventRateBuckets: number[] = new Array(eventRateBucketCount).fill(0);
  for (let index = state.eventTimestampStart; index < state.eventTimestamps.length; index += 1) {
    const ts = state.eventTimestamps[index];
    const bucketsAgo = Math.floor((now - ts) / eventRateBucketDurationMs);
    if (bucketsAgo >= 0 && bucketsAgo < eventRateBucketCount) {
      eventRateBuckets[eventRateBucketCount - 1 - bucketsAgo] += 1;
    }
  }

  return {
    totalEvents: state.totalEvents,
    totalSessions: sessionRows.length,
    activeSessions,
    completedSessions,
    attentionSessions,
    failureEvents: sessionRows.reduce((total, session) => total + session.failureCount, 0),
    denialEvents: sessionRows.reduce((total, session) => total + session.denialCount, 0),
    clarificationEvents: sessionRows.reduce((total, session) => total + session.clarificationCount, 0),
    testLoopEvents: sessionRows.reduce((total, session) => total + session.testLoopCount, 0),
    compressionEvents: sessionRows.reduce((total, session) => total + session.compressionCount, 0),
    lastUpdatedAt: state.lastUpdatedAt,
    statusBreakdown: {
      active: sessionRows.filter((session) => session.status === "active").length,
      attention: attentionSessions,
      completed: sessionRows.filter((session) => session.status === "completed").length,
    },
    activeSessionRows,
    historicalSessionRows,
    toolSummary: summarizeGroups(sessions, (session) => session.tool).slice(0, options.groupLimit ?? 6),
    projectSummary: summarizeGroups(sessions, (session) => session.project ?? "-").slice(0, options.groupLimit ?? 6),
    recentEvents: state.recentEvents.map((row) => row.text),
    recentEventTypes: state.recentEvents.map((row) => row.kind),
    eventRateBuckets,
  };
}

export function createSessionWatchFormatter(
  theme: TerminalTheme = createTerminalTheme(),
): (event: AgentSmithEvent) => string {
  const sessions = new Map<string, SessionWatchState>();
  let active = 0;

  return (event) => {
    const update = updateSession(sessions, event);
    const { session, counter } = update;
    active += update.activeChange;
    let level = "EVENT";
    let detail = update.detail;

    if (event.event_type === "session_start") {
      level = "START";
      detail = "session opened";
    } else if (event.event_type === "session_stop" || event.event_type === "session_end") {
      level = event.event_type === "session_end" ? "END" : "STOP";
      detail = [
        session.stopReason ?? "unknown",
        formatWatchDuration(session.durationSeconds),
        `events=${session.eventCount}`,
        ...sessionCounters.flatMap(({ count, label }) => (session[count] ? [`${label}=${session[count]}`] : [])),
      ].join(" ");
    } else if (counter) {
      level = counter.label.toUpperCase();
      detail += ` ${counter.label}=${session[counter.count]}`;
    }

    const time = event.ts.slice(11, 19);
    const project = watchProject(event) ?? session.project ?? "-";
    const tone = eventTone(event.event_type);

    return [
      theme.muted(time),
      theme.tone(level.padEnd(8), tone),
      theme.accent(session.tool.padEnd(8)),
      project.padEnd(18),
      theme.muted(event.session_id.slice(0, 8)),
      theme.dim(`active=${active}`),
      truncate(detail),
    ].join(" ");
  };
}
