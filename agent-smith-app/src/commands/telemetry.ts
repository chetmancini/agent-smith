import { readFileSync } from "node:fs";
import { createEvent } from "../lib/events";
import { resolvePaths } from "../lib/paths";
import { rollupEvents } from "../lib/rollup";
import { appendEvent } from "../lib/store";
import type { TerminalTheme } from "../lib/terminal-theme";
import { type CliIO, CliUsageError, jsonOnly, shiftValue, writeJson } from "./options";

function parseMetadata(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CliUsageError(`Invalid metadata JSON: ${(error as Error).message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError("Metadata must be a JSON object");
  }

  return parsed as Record<string, unknown>;
}

export async function handleEmit(args: string[], io: CliIO): Promise<number> {
  const eventType = args.shift();
  if (!eventType) {
    throw new CliUsageError("emit requires an event type");
  }

  let tool: string | undefined;
  let sessionId: string | undefined;
  let sessionHint: string | undefined;
  let timestamp: string | undefined;
  let readMetadata: () => string | Promise<string> = () => "{}";

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftValue(args, "--tool");
        break;
      case "--session-id":
        sessionId = shiftValue(args, "--session-id");
        break;
      case "--session-hint":
        sessionHint = shiftValue(args, "--session-hint");
        break;
      case "--ts":
        timestamp = shiftValue(args, "--ts");
        break;
      case "--metadata": {
        const value = shiftValue(args, flag);
        readMetadata = () => value;
        break;
      }
      case "--metadata-file": {
        const path = shiftValue(args, flag);
        readMetadata = () => readFileSync(path, "utf8");
        break;
      }
      case "--metadata-stdin":
        readMetadata = () => io.readStdin();
        break;
      default:
        throw new CliUsageError(`Unknown emit argument: ${flag}`);
    }
  }

  const metadata = parseMetadata(await readMetadata());
  const paths = resolvePaths();
  const event = createEvent({
    eventType,
    tool,
    sessionId,
    sessionHint,
    timestamp,
    metadata,
  });
  appendEvent(paths, event);
  writeJson(io, { ok: true, paths, event });
  return 0;
}

export function handleRollup(args: string[], io: CliIO, theme: TerminalTheme): number {
  const json = jsonOnly("rollup", args);
  const result = rollupEvents();
  if (json) {
    writeJson(io, result);
  } else {
    io.stdout(
      `${theme.success("Rolled up")} ${result.ingestedEvents} events, ${theme.warning(`skipped ${result.skippedLines}`)} malformed lines, ${theme.dim("next offset")} ${result.nextOffset}\n`,
    );
  }
  return 0;
}

export function handlePaths(args: string[], io: CliIO, theme: TerminalTheme): number {
  const json = jsonOnly("paths", args);
  const paths = resolvePaths();
  if (json) {
    writeJson(io, paths);
  } else {
    io.stdout(`${theme.dim("metricsDir:")} ${paths.metricsDir}\n`);
    io.stdout(`${theme.dim("eventsFile:")} ${paths.eventsFile}\n`);
    io.stdout(`${theme.dim("dbFile:")} ${paths.dbFile}\n`);
    io.stdout(`${theme.dim("reportsDir:")} ${paths.reportsDir}\n`);
  }
  return 0;
}
