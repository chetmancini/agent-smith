#!/usr/bin/env bun

import process from "node:process";
import { handleImprovement, handleReview } from "./commands/automation";
import { handleInstall } from "./commands/install";
import { type CliIO, CliUsageError, jsonOnly, writeJson } from "./commands/options";
import { handleReport, openUsage } from "./commands/reports";
import { handleSchema } from "./commands/schema";
import { handleEmit, handlePaths, handleRollup } from "./commands/telemetry";
import { handleDemo, handleWatch } from "./commands/watch";
import { renderDoctorReport, runDoctor } from "./lib/doctor";
import type { LoopRuntime } from "./lib/loop";
import type { ImproveRuntime } from "./lib/recommendations";
import type { SchemaToolRuntime } from "./lib/schema-tools";
import { createTerminalTheme, shouldUseColor, type TerminalTheme } from "./lib/terminal-theme";

export type { CliIO };

export interface CliRuntimeOverrides {
  improve?: ImproveRuntime;
  loop?: LoopRuntime;
  schema?: SchemaToolRuntime;
}

function defaultIo(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readStdin: async () => await new Response(Bun.stdin.stream()).text(),
    isTTY: Boolean(process.stdout.isTTY),
  };
}

function usage(theme: TerminalTheme = createTerminalTheme()): string {
  return `${theme.bold(theme.accent("Usage:"))}
  agent-smith emit <event_type> [--tool TOOL] [--session-id ID] [--session-hint TEXT] [--metadata JSON|--metadata-file FILE|--metadata-stdin]
  agent-smith rollup [--json]
  agent-smith report [--tool TOOL] [--project NAME] [--limit N] [--format text|json|html]
  ${openUsage}  Open the dashboard in your browser
  agent-smith dashboard [--tool TOOL] [--project NAME] [--days N] [--include-details] [--format text|html|json] [--output FILE]
  agent-smith improve [--tool TOOL|all] [--repo-root PATH] [--project NAME] [--sessions N] [--limit N] [--include-settings] [--refresh-schema] [--format text|json]
  agent-smith loop [--tool TOOL|all] [--repo-root PATH] [--project NAME] [--sessions N] [--limit N] [--include-settings] [--refresh-schema] [--iterations N] [--include-unsafe] [--format text|json]
  agent-smith review [list [--all] | show ID | approve ID | dismiss ID | reopen ID | recover ID --inspected] [--repo-root PATH] [--tool TOOL] [--format text|json]
  agent-smith watch [--tool TOOL] [--project NAME] [--tail N] [--poll-ms N] [--view tui|sessions|events] [--json]
  agent-smith demo [--demo-dir PATH] [--delay-ms N] [--no-watch] [--json]
  agent-smith refresh-schemas [--tool TOOL] [--json]
  agent-smith validate-agent-config [--tool TOOL] [--refresh] [--json]
  agent-smith validate-schemas [--tool TOOL] [--refresh] [--json]
  agent-smith upgrade-settings [--tool TOOL] [--refresh] [--format text|json]
  agent-smith update-settings [--tool TOOL] [--refresh] [--format text|json]
  agent-smith install-codex [--repo-root PATH] [--json]
  agent-smith install-pi [--repo-root PATH] [--json]
  agent-smith install-grok [--repo-root PATH] [--json]
  agent-smith doctor [--json]
  agent-smith paths [--json]
`;
}

function handleDoctor(args: string[], io: CliIO, theme: TerminalTheme): number {
  const json = jsonOnly("doctor", args);
  const report = runDoctor();
  if (json) {
    writeJson(io, report);
  } else {
    io.stdout(renderDoctorReport(report, theme));
  }

  return report.overallStatus === "fail" ? 1 : 0;
}

export async function runCli(
  argv: string[],
  io: CliIO = defaultIo(),
  runtime: CliRuntimeOverrides = {},
): Promise<number> {
  const theme = createTerminalTheme({
    color: shouldUseColor({
      isTTY: io.isTTY ?? process.stdout.isTTY,
    }),
  });
  const args = [...argv];
  const command = args.shift();

  if (!command || command === "-h" || command === "--help") {
    io.stdout(usage(theme));
    return 0;
  }

  switch (command) {
    case "emit":
      return await handleEmit(args, io);
    case "rollup":
      return handleRollup(args, io, theme);
    case "open":
    case "dashboard":
    case "report":
      return handleReport(command, args, io, theme);
    case "improve":
      return await handleImprovement(command, args, io, theme, runtime.improve);
    case "review":
      return handleReview(args, io, runtime.loop);
    case "loop":
      return await handleImprovement(command, args, io, theme, runtime.loop);
    case "watch":
      return await handleWatch(args, io, theme);
    case "demo":
      return await handleDemo(args, io, theme);
    case "refresh-schemas":
      return await handleSchema("refresh-schemas", args, io, theme, runtime.schema);
    case "validate-agent-config":
    case "validate-schemas":
      return await handleSchema("validate-agent-config", args, io, theme, runtime.schema);
    case "upgrade-settings":
    case "update-settings":
      return await handleSchema("upgrade-settings", args, io, theme, runtime.schema);
    case "install-codex":
    case "install-pi":
    case "install-grok":
      return handleInstall(command, args, io, theme);
    case "doctor":
      return handleDoctor(args, io, theme);
    case "paths":
      return handlePaths(args, io, theme);
    default:
      throw new CliUsageError(`Unknown command: ${command}`);
  }
}

async function main(): Promise<void> {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (error) {
    if (error instanceof CliUsageError) {
      const theme = createTerminalTheme({
        color: shouldUseColor({ isTTY: process.stderr.isTTY }),
      });
      process.stderr.write(`${theme.danger(error.message)}\n\n${usage(theme)}`);
      process.exitCode = 1;
      return;
    }

    process.stderr.write(`Agent Smith: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
