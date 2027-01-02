import { type SupportedAgentTool, validateToolName } from "../agent-hosts";
import { signalByEvent } from "../signals";

// Describe the shipped integrations. A particular installation may be older,
// customized or disabled, so recorded counts are kept separate from support.
const metrics = {
  session_start: { label: "Session starts" },
  tool_attempt: { label: "Tool calls" },
  command_failure: { label: "Command failures", issue: "Command failure" },
  tool_failure: { label: "Tool failures", issue: "Tool failure" },
  session_error: { label: "Session errors", issue: "Session error" },
  stop_failure: { label: "Stop failures", issue: "Stop failure" },
  test_failure_loop: { label: "Test loops", issue: "Test loop" },
  permission_request: { label: "Permission requests" },
  permission_denied: { label: "Permission denials", issue: "Permission denied" },
  permission_auto_denied: { label: "Auto-denials", issue: "Auto-denial" },
  permission_granted: { label: "Permission grants" },
  clarifying_question: { label: "Clarifications" },
  context_compression: { label: "Compactions" },
  subagent_start: { label: "Subagent starts" },
  file_edited: { label: "File edits" },
  usage: { label: "Sessions with usage" },
};

export type MetricKey = keyof typeof metrics;
export type Support = "supported" | "limited" | "unavailable" | "unknown";
const metricKeys = Object.keys(metrics) as MetricKey[];
export function isMetric(kind: string): kind is MetricKey {
  return Object.hasOwn(metrics, kind);
}

export const issueCategories = new Map<string, string>();
for (const [key, metric] of Object.entries(metrics)) {
  if ("issue" in metric) issueCategories.set(key, metric.issue);
}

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
    label: metrics[key].label,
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
