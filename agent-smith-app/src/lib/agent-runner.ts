import { resolve } from "node:path";
import { type SupportedAgentTool, findBinary, toolBinary } from "./agent-hosts";

export interface AgentRunInput {
  tool: SupportedAgentTool;
  prompt: string;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  phase?: "analysis" | "apply" | "evaluation";
}

export interface AgentRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type AgentRunner = (input: AgentRunInput) => AgentRunResult;

export function agentCommand(
  tool: SupportedAgentTool,
  prompt: string,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
  phase: AgentRunInput["phase"] = "analysis",
): string[] {
  const name = env.AGENT_CLI || toolBinary(tool);
  const binary = name.includes("/") ? resolve(name) : findBinary(name, env);
  if (!binary) throw new Error(`${name} CLI not found in PATH`);

  const apply = phase === "apply";
  switch (tool) {
    case "claude":
    case "grok":
      return [binary, "--permission-mode", apply ? "acceptEdits" : "plan", "-p", prompt];
    case "antigravity":
      return [binary, "--mode", apply ? "accept-edits" : "plan", "--disable-slash-commands", "-p", prompt];
    case "gemini":
      return [binary, "--approval-mode", apply ? "auto_edit" : "plan", "-p", prompt];
    case "codex":
      return [binary, "exec", "-C", repoRoot, "--sandbox", apply ? "workspace-write" : "read-only", prompt];
    case "opencode":
      return [binary, "run", ...(apply ? [] : ["--agent", "plan"]), prompt];
    case "pi":
      return [binary, ...(apply ? [] : ["--tools", "read,grep,find,ls"]), "-p", prompt];
  }
}

export const defaultRunAgent: AgentRunner = (input) => {
  const command = agentCommand(input.tool, input.prompt, input.repoRoot, input.env, input.phase);
  const proc = Bun.spawnSync(command, {
    env: {
      ...input.env,
      AGENT_SMITH_TOOL: input.tool,
      AGENT_METRICS_ENABLED: "0",
      AUTO_ANALYZE_ENABLED: "0",
      NO_COLOR: "1",
    },
    cwd: input.repoRoot,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
};

// Some hosts include progress messages, tool-call JSON or Markdown fences before the answer.
export function extractJsonObject(output: string): Record<string, unknown> {
  const text = Bun.stripANSI(output);
  const starts = [...text.matchAll(/^\s*\{/gm)].reverse();
  const end = text.lastIndexOf("}");
  for (const start of starts) {
    try {
      const value = JSON.parse(text.slice(start.index, end + 1));
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // A nested object or a log line is not the final response.
    }
  }
  throw new Error("agent output did not include a valid JSON object");
}

const phaseLabels = { analysis: "reasoning engine", apply: "apply step", evaluation: "evaluation step" };

export function runAgentChecked(runAgent: AgentRunner, input: AgentRunInput): string {
  const result = runAgent(input);
  if (result.exitCode !== 0) {
    const label = phaseLabels[input.phase ?? "analysis"];
    throw new Error(
      `${label} failed for ${input.tool}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout;
}
