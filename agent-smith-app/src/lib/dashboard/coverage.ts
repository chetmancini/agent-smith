import { type SupportedAgentTool, validateToolName } from "../agent-hosts";
import type { Signal } from "../recommendations";

// Describe the shipped integrations. A particular installation may be older,
// customized or disabled, so recorded counts are kept separate from support.
const metrics = {
  session_start: "Session starts",
  tool_attempt: "Tool calls",
  command_failure: "Command failures",
  tool_failure: "Tool failures",
  session_error: "Session errors",
  stop_failure: "Stop failures",
  test_failure_loop: "Test loops",
  permission_request: "Permission requests",
  permission_denied: "Permission denials",
  permission_auto_denied: "Auto-denials",
  permission_granted: "Permission grants",
  clarifying_question: "Clarifications",
  context_compression: "Compactions",
  subagent_start: "Subagent starts",
  file_edited: "File edits",
  usage: "Sessions with usage",
};

export type MetricKey = keyof typeof metrics;
export type Support = "supported" | "limited" | "unavailable" | "unknown";
const metricKeys = Object.keys(metrics) as MetricKey[];
export function isMetric(kind: string): kind is MetricKey {
  return Object.hasOwn(metrics, kind);
}

export const issueCategories = new Map([
  ["tool_failure", "Tool failure"],
  ["command_failure", "Command failure"],
  ["session_error", "Session error"],
  ["stop_failure", "Stop failure"],
  ["test_failure_loop", "Test loop"],
  ["permission_denied", "Permission denied"],
  ["permission_auto_denied", "Auto-denial"],
]);

export const signalByEvent: Partial<Record<MetricKey, Signal>> = {
  tool_failure: "failures",
  command_failure: "failures",
  session_error: "failures",
  stop_failure: "failures",
  permission_denied: "permissionDenials",
  permission_auto_denied: "permissionDenials",
  test_failure_loop: "testFailureLoops",
  clarifying_question: "clarifications",
  context_compression: "contextCompression",
};

type Integration = Partial<Record<MetricKey, true | string>>;
const common = { session_start: true, command_failure: true, clarifying_question: true } as const;
const transcript = "Requires a compatible transcript and shell rollup";
const integrations: Record<SupportedAgentTool, Integration> = {
  claude: {
    ...common,
    tool_attempt: "Bash, Edit, Write and Agent",
    tool_failure: true,
    permission_request: true,
    test_failure_loop: true,
    subagent_start: true,
    usage: transcript,
  },
  antigravity: {
    session_start: true,
    tool_attempt: "Shell, edit, write and subagent calls",
    tool_failure: "Runtime errors and nonzero shell exit codes, without commands or output",
  },
  gemini: {
    ...common,
    tool_attempt: "Shell, write and replace",
    tool_failure: "Shell only",
    permission_request: true,
    test_failure_loop: true,
    context_compression: true,
    usage: transcript,
  },
  codex: {
    ...common,
    tool_attempt: "Bash only",
    tool_failure: "Bash only",
    context_compression: true,
    subagent_start: true,
    usage: transcript,
  },
  opencode: {
    ...common,
    tool_attempt: "Requires the SDK before-execution hook",
    tool_failure: true,
    session_error: true,
    test_failure_loop: true,
    permission_denied: true,
    permission_granted: true,
    context_compression: true,
    file_edited: true,
  },
  pi: {
    ...common,
    tool_attempt: "Bash, edit and write",
    tool_failure: "Bash, edit and write",
    test_failure_loop: true,
    context_compression: true,
    usage: transcript,
  },
  grok: {
    ...common,
    tool_attempt: "Terminal and replace",
    tool_failure: true,
    test_failure_loop: true,
    subagent_start: true,
    context_compression: true,
    usage: transcript,
  },
};

export function capabilitiesFor(tools: string[]) {
  return metricKeys.map((key) => ({
    key,
    label: metrics[key],
    signal: signalByEvent[key],
    hosts: tools.map((tool) => {
      const integration = validateToolName(tool) ? integrations[tool] : undefined;
      const value = integration?.[key];
      const support: Support = !integration
        ? "unknown"
        : value === true
          ? "supported"
          : value
            ? "limited"
            : "unavailable";
      return { tool, support, note: typeof value === "string" ? value : undefined };
    }),
  }));
}
