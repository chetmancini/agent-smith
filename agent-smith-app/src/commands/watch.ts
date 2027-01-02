import { renderFullLoopDemo, runFullLoopDemo } from "../lib/demo";
import type { AgentSmithEvent } from "../lib/events";
import { resolvePaths } from "../lib/paths";
import type { TerminalTheme } from "../lib/terminal-theme";
import { runWatchTui } from "../lib/watch-tui";
import { createSessionWatchFormatter, formatWatchedEvent, watchEvents } from "../lib/watch";

import { type CliIO, CliUsageError, parseInteger, shiftValue, writeJson } from "./options";

export async function handleWatch(args: string[], io: CliIO, theme: TerminalTheme): Promise<number> {
  let tool: string | undefined;
  let project: string | undefined;
  let tail = 0;
  let pollMs = 1000;
  let json = false;
  let view: "tui" | "sessions" | "events" | null = null;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftValue(args, "--tool");
        break;
      case "--project":
        project = shiftValue(args, "--project");
        break;
      case "--tail":
        tail = parseInteger(shiftValue(args, "--tail"), "--tail");
        break;
      case "--poll-ms":
        pollMs = parseInteger(shiftValue(args, "--poll-ms"), "--poll-ms");
        break;
      case "--view": {
        const value = shiftValue(args, "--view");
        if (value !== "tui" && value !== "sessions" && value !== "events") {
          throw new CliUsageError(`Unsupported watch view: ${value}`);
        }
        view = value;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new CliUsageError(`Unknown watch argument: ${flag}`);
    }
  }

  const resolvedView = view ?? (json ? "events" : process.stdout.isTTY && process.stdin.isTTY ? "tui" : "sessions");
  if (json && resolvedView === "tui") {
    throw new CliUsageError("--json cannot be combined with --view tui");
  }

  if (resolvedView === "tui") {
    return await runWatchTui(resolvePaths(), { tool, project, tail, pollMs });
  }

  const controller = new AbortController();
  const close = () => controller.abort();
  const format = json
    ? JSON.stringify
    : resolvedView === "events"
      ? (event: AgentSmithEvent) => formatWatchedEvent(event, theme)
      : createSessionWatchFormatter(theme);
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try {
    for await (const event of watchEvents(resolvePaths(), { tool, project, tail, pollMs, signal: controller.signal })) {
      io.stdout(`${format(event)}\n`);
    }
  } finally {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
  return 0;
}

export async function handleDemo(args: string[], io: CliIO, theme: TerminalTheme): Promise<number> {
  let demoDir: string | undefined;
  let delayMs: number | undefined;
  let json = false;
  let watch = true;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--demo-dir":
        demoDir = shiftValue(args, "--demo-dir");
        break;
      case "--delay-ms":
        delayMs = parseInteger(shiftValue(args, "--delay-ms"), "--delay-ms");
        break;
      case "--json":
        json = true;
        break;
      case "--no-watch":
        watch = false;
        break;
      default:
        throw new CliUsageError(`Unknown demo argument: ${flag}`);
    }
  }

  const canWatch = watch && Boolean(io.isTTY ?? process.stdout.isTTY) && Boolean(process.stdin.isTTY);
  if (watch && !canWatch) {
    io.stderr(`${theme.warning("demo watch skipped: terminal is not interactive; running headless demo")}\n`);
  }

  const result = await runFullLoopDemo({
    demoDir,
    delayMs,
    watch: canWatch,
  });

  if (json) {
    writeJson(io, result);
  } else {
    io.stdout(renderFullLoopDemo(result));
  }

  return 0;
}
