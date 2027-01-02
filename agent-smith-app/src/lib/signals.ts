const eventTypes = {
  failures: ["command_failure", "tool_failure", "session_error", "stop_failure"],
  permissionDenials: ["permission_denied", "permission_auto_denied"],
  clarifications: ["clarifying_question"],
  contextCompression: ["context_compression"],
  testFailureLoops: ["test_failure_loop"],
} as const;

export type Signal = keyof typeof eventTypes;
export const signals = Object.keys(eventTypes) as Signal[];

const byEvent: Record<string, Signal> = Object.create(null);
for (const signal of signals) {
  for (const kind of eventTypes[signal]) byEvent[kind] = signal;
}
export const signalByEvent: Readonly<Partial<Record<string, Signal>>> = byEvent;

export function signalEventTypes(signal: Signal): string {
  return eventTypes[signal].map((kind) => `'${kind}'`).join(",");
}

// Fixed SQL literals shared by reports and recommendation evidence.
// The order is also the presentation order in the improvement prompt.
export const evidenceOrder: readonly Signal[] = [
  "failures",
  "clarifications",
  "permissionDenials",
  "contextCompression",
  "testFailureLoops",
];
