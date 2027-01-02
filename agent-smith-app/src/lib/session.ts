import type { Signal } from "./signals";

export interface SessionSummary {
  sessionId: string;
  tool: string;
  project: string | null;
  status: "active" | "active-attention" | "attention" | "completed";
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number | null;
  stopReason: string | null;
  eventCount: number;
  failureCount: number;
  denialCount: number;
  clarificationCount: number;
  testLoopCount: number;
  compressionCount: number;
  lastSnippet: string | null;
}

export const sessionSignals = {
  failures: { count: "failureCount", label: "fail", attention: true, tone: "danger" },
  permissionDenials: { count: "denialCount", label: "deny", attention: true, tone: "warning" },
  clarifications: { count: "clarificationCount", label: "ask", attention: false, tone: "info" },
  testFailureLoops: { count: "testLoopCount", label: "loop", attention: true, tone: "warning" },
  contextCompression: { count: "compressionCount", label: "compress", attention: true, tone: "warning" },
} as const satisfies Record<Signal, { count: keyof SessionSummary; label: string; attention: boolean; tone: string }>;

export const sessionCounters = Object.values(sessionSignals);
export const attentionCounters = sessionCounters.filter(({ attention }) => attention);
