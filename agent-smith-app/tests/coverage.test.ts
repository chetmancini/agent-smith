import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUPPORTED_AGENT_TOOLS } from "../src/lib/agent-hosts";
import { capabilitiesFor, type MetricKey } from "../src/lib/dashboard/coverage";

const matrix = capabilitiesFor([...SUPPORTED_AGENT_TOOLS]);

test("dashboard capabilities match the commands registered in each hook manifest", () => {
  const scripts: Record<MetricKey, string | null> = {
    session_start: "session-start.sh",
    tool_attempt: "tool-attempt.sh",
    command_failure: "tool-failure.sh",
    tool_failure: "tool-failure.sh",
    session_error: null,
    stop_failure: "stop-failure.sh",
    test_failure_loop: "test-result.sh",
    permission_request: "permission-request.sh",
    permission_denied: "permission-denied.sh",
    permission_auto_denied: "permission-auto-denied.sh",
    permission_granted: null,
    clarifying_question: "vague-prompt.sh",
    context_compression: "compact.sh",
    subagent_start: "subagent-start.sh",
    file_edited: null,
    usage: "session-start.sh",
  };
  for (const [tool, file] of [
    ["claude", "hooks/hooks.json"],
    ["gemini", "gemini-extension/hooks/hooks.json"],
    ["codex", ".codex/hooks.json"],
    ["grok", ".grok/hooks/hooks.json"],
    ["grok", "grok-plugin/hooks/hooks.json"],
  ]) {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../..", file), "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const commands = Object.values(manifest.hooks)
      .flat()
      .flatMap((group) => group.hooks.map((h) => h.command));
    const registered = matrix
      .filter(({ key }) => {
        const script = scripts[key];
        return script && commands.some((cmd) => cmd.includes(script));
      })
      .map((row) => row.key);
    expect(
      matrix
        .filter((row) => row.hosts.some((h) => h.tool === tool && h.support !== "unavailable"))
        .map((row) => row.key),
    ).toEqual(registered);
  }
});

test("native integrations distinguish attempts, failures, decisions and session errors", () => {
  for (const [tool, expected] of [
    [
      "opencode",
      [
        "session_start",
        "tool_attempt",
        "command_failure",
        "tool_failure",
        "session_error",
        "test_failure_loop",
        "permission_denied",
        "permission_granted",
        "clarifying_question",
        "context_compression",
        "file_edited",
      ],
    ],
    [
      "pi",
      [
        "session_start",
        "tool_attempt",
        "command_failure",
        "tool_failure",
        "test_failure_loop",
        "clarifying_question",
        "context_compression",
        "usage",
      ],
    ],
  ] as const) {
    const rows = capabilitiesFor([tool]);
    expect(rows.filter((row) => row.hosts[0].support !== "unavailable").map((row) => row.key)).toEqual([...expected]);
  }
});
