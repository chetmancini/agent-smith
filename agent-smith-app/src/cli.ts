#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  type SupportedAgentTool,
  validateToolName,
  improvementRoot,
  findBinary,
  toolBinary,
  SUPPORTED_AGENT_TOOLS,
} from "./lib/agent-hosts";
import { installCodexPlugin } from "./lib/codex-install";
import { collectDashboard } from "./lib/dashboard/data";
import { renderHtml } from "./lib/dashboard/html";
import { summarize, type Scope } from "./lib/dashboard/model";
import { renderTerminal } from "./lib/dashboard/terminal";
import { renderFullLoopDemo, runFullLoopDemo } from "./lib/demo";
import { renderDoctorReport, runDoctor } from "./lib/doctor";
import { createEvent } from "./lib/events";
import { listReviews, reviewAction } from "./lib/review-queue";
import { approveReview, type LoopFilters, type LoopRuntime, renderLoopReport, runImprovementLoop } from "./lib/loop";
import { resolvePaths } from "./lib/paths";
import { installPiPackage } from "./lib/pi-install";
import { installGrokPlugin } from "./lib/grok-install";
import { generateImprovementReport, renderImprovementReport } from "./lib/recommendations";
import type { ImproveRuntime } from "./lib/recommendations";
import { generateReport, renderTextReport } from "./lib/report";
import { rollupEvents } from "./lib/rollup";
import {
  generateUpgradeSettingsReport,
  refreshSchemaCache,
  renderRefreshSchemaResult,
  renderUpgradeSettingsReport,
  renderValidationReport,
  type SchemaToolRuntime,
  validateAgentConfig,
} from "./lib/schema-tools";
import { appendEvent } from "./lib/store";
import { createTerminalTheme, shouldUseColor, type TerminalTheme } from "./lib/terminal-theme";
import { runWatchTui } from "./lib/watch-tui";
import { createSessionWatchFormatter, formatWatchedEvent, watchEvents } from "./lib/watch";

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  isTTY?: boolean;
}

export interface CliRuntimeOverrides {
  improve?: ImproveRuntime;
  loop?: LoopRuntime;
  schema?: SchemaToolRuntime;
}

class CliUsageError extends Error {}

function defaultIo(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readStdin: async () => await new Response(Bun.stdin.stream()).text(),
    isTTY: Boolean(process.stdout.isTTY),
  };
}

const openUsage = "agent-smith open [--tool TOOL] [--project NAME] [--days N] [--include-details]";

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

function shiftValue(args: string[], flag: string): string {
  const value = args.shift();
  if (!value) {
    throw new CliUsageError(`Missing value for ${flag}`);
  }
  return value;
}

function parseInteger(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new CliUsageError(`Invalid integer for ${flag}: ${value}`);
  }
  return parsed;
}

function shiftTelemetryToolValue(args: string[], flag: string): string {
  return shiftValue(args, flag);
}

function shiftSupportedToolValue(args: string[], flag: string): SupportedAgentTool {
  const value = shiftValue(args, flag);
  if (!validateToolName(value)) {
    throw new CliUsageError(`Unsupported tool for ${flag}: ${value}`);
  }
  return value;
}

async function parseMetadata(args: string[], io: CliIO): Promise<Record<string, unknown>> {
  let raw = "{}";

  while (args.length > 0) {
    const flag = args[0];
    if (flag === "--metadata") {
      args.shift();
      raw = shiftValue(args, "--metadata");
    } else if (flag === "--metadata-file") {
      args.shift();
      raw = readFileSync(shiftValue(args, "--metadata-file"), "utf8");
    } else if (flag === "--metadata-stdin") {
      args.shift();
      raw = await io.readStdin();
    } else {
      break;
    }
  }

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

function writeJson(io: CliIO, payload: unknown): void {
  io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
}

async function handleEmit(args: string[], io: CliIO): Promise<number> {
  const eventType = args.shift();
  if (!eventType) {
    throw new CliUsageError("emit requires an event type");
  }

  let tool: string | undefined;
  let sessionId: string | undefined;
  let sessionHint: string | undefined;
  let timestamp: string | undefined;
  let metadataSource: {
    kind: "inline" | "file" | "stdin";
    value?: string;
  } | null = null;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftTelemetryToolValue(args, "--tool");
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
      case "--metadata":
        metadataSource = {
          kind: "inline",
          value: shiftValue(args, "--metadata"),
        };
        break;
      case "--metadata-file":
        metadataSource = {
          kind: "file",
          value: shiftValue(args, "--metadata-file"),
        };
        break;
      case "--metadata-stdin":
        metadataSource = { kind: "stdin" };
        break;
      default:
        throw new CliUsageError(`Unknown emit argument: ${flag}`);
    }
  }

  const metadataArgs: string[] = [];
  if (metadataSource?.kind === "inline") {
    const value = metadataSource.value;
    if (!value) {
      throw new CliUsageError("Missing value for --metadata");
    }
    metadataArgs.push("--metadata", value);
  } else if (metadataSource?.kind === "file") {
    const value = metadataSource.value;
    if (!value) {
      throw new CliUsageError("Missing value for --metadata-file");
    }
    metadataArgs.push("--metadata-file", value);
  } else if (metadataSource?.kind === "stdin") {
    metadataArgs.push("--metadata-stdin");
  }

  const metadata = await parseMetadata(metadataArgs, io);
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

function handleRollup(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--json") {
      json = true;
      continue;
    }
    throw new CliUsageError(`Unknown rollup argument: ${flag}`);
  }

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

function openDashboard(html: string, io: CliIO): number {
  const file = resolve(tmpdir(), `agent-smith-${randomUUID()}.html`);
  writeFileSync(file, html, { mode: 0o600, flag: "wx" });
  const [launcher, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", pathToFileURL(file).href]
      : [process.platform === "darwin" ? "open" : "xdg-open", file];
  const result = spawnSync(launcher, args, { stdio: "ignore" });
  if (result.status !== 0) {
    const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`;
    io.stderr(`Could not open the dashboard with ${launcher} (${reason}). Open this file in your browser.\n${file}\n`);
    return 1;
  }
  io.stdout(`Opened dashboard: ${file}\n`);
  return 0;
}

function handleReport(
  command: "report" | "dashboard" | "open",
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
): number {
  const dashboard = command !== "report";
  const scope: Scope = {};
  let format: string | undefined;
  let output: string | undefined;
  let details = false;
  let limit = 5;
  while (args.length) {
    const flag = args.shift() as string;
    switch (flag) {
      case "--help":
      case "-h":
        if (command !== "open") break;
        io.stdout(
          `${openUsage}\nOpen a fresh offline dashboard in your default browser. The private HTML file stays in the system temporary directory.\n`,
        );
        return 0;
      case "--tool":
        scope.tool = shiftTelemetryToolValue(args, flag);
        continue;
      case "--project":
        scope.project = shiftValue(args, flag);
        continue;
      case "--format":
        if (command === "open") break;
        format = shiftValue(args, flag);
        if (!["text", "html", "json"].includes(format))
          throw new CliUsageError(`Unsupported ${command} format: ${format}`);
        continue;
      case "--limit":
        if (dashboard) break;
        limit = parseInteger(shiftValue(args, flag), flag);
        continue;
      case "--include-details":
        if (!dashboard) break;
        details = true;
        continue;
      case "--output":
        if (command !== "dashboard") break;
        output = shiftValue(args, flag);
        continue;
      case "--days":
        if (!dashboard) break;
        scope.days = Number(shiftValue(args, flag));
        if (!Number.isSafeInteger(scope.days) || scope.days < 1 || scope.days > 36500)
          throw new CliUsageError("--days must be between 1 and 36500");
        continue;
    }
    throw new CliUsageError(`Unknown ${command} argument: ${flag}`);
  }
  format ??= output ? "html" : "text";
  if (!dashboard && format !== "html") {
    const report = generateReport(resolvePaths(), { ...scope, limit });
    if (format === "json") writeJson(io, report);
    else io.stdout(renderTextReport(report, theme));
    return 0;
  }

  const data = collectDashboard(resolvePaths(), scope, details);
  if (command === "open") return openDashboard(renderHtml(data), io);
  let content: string;
  if (format === "html") content = renderHtml(data);
  else {
    const model = summarize(data);
    content =
      format === "json"
        ? `${JSON.stringify({ generatedAt: data.generatedAt, scope, ...model }, null, 2)}\n`
        : renderTerminal(data, model, output ? createTerminalTheme() : theme, output ? 88 : process.stdout.columns);
  }
  if (output) {
    writeFileSync(output, content, { mode: 0o600, flag: "wx" });
    io.stdout(`Dashboard saved to ${output}\n`);
  } else io.stdout(content);
  return 0;
}

async function handleImprovement(
  mode: "improve" | "loop",
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
  runtime: ImproveRuntime = {},
): Promise<number> {
  let tool: SupportedAgentTool | "all" | undefined;
  let json = false;
  const filters: LoopFilters = {};
  const env = runtime.env ?? process.env;
  let repoRoot = runtime.repoRoot;
  while (args.length) {
    const flag = args.shift() as string;
    switch (flag) {
      case "--tool": {
        const value = shiftValue(args, flag);
        if (value !== "all" && !validateToolName(value))
          throw new CliUsageError(`Unsupported tool for ${flag}: ${value}`);
        tool = value;
        break;
      }
      case "--repo-root":
        repoRoot = shiftValue(args, flag);
        break;
      case "--project":
        filters.project = shiftValue(args, flag);
        break;
      case "--limit":
      case "--sessions":
      case "--iterations": {
        if (flag === "--iterations" && mode !== "loop") throw new CliUsageError(`Unknown improve argument: ${flag}`);
        const value = Number(shiftValue(args, flag));
        if (!Number.isSafeInteger(value) || value < 1) throw new CliUsageError(`${flag} must be a positive integer`);
        if (flag === "--sessions") filters.sessions = value;
        if (flag === "--limit") filters.limit = value;
        if (flag === "--iterations") filters.iterations = value;
        break;
      }
      case "--refresh-schema":
        filters.refreshSchema = true;
        break;
      case "--include-settings":
        filters.includeSettings = true;
        break;
      case "--include-unsafe":
        if (mode !== "loop") throw new CliUsageError(`Unknown improve argument: ${flag}`);
        filters.includeUnsafe = true;
        break;
      case "--format": {
        const value = shiftValue(args, flag);
        if (value !== "text" && value !== "json") throw new CliUsageError(`Unsupported ${mode} format: ${value}`);
        json = value === "json";
        break;
      }
      default:
        throw new CliUsageError(`Unknown ${mode} argument: ${flag}`);
    }
  }

  const run = async (selected?: SupportedAgentTool) => {
    const options = { ...filters, tool: selected };
    const context = { ...runtime, repoRoot };
    const report =
      mode === "loop"
        ? await runImprovementLoop(options, context)
        : await generateImprovementReport(resolvePaths(env), options, context);
    if (!json)
      io.stdout("stopReason" in report ? renderLoopReport(report, theme) : renderImprovementReport(report, theme));
    return report;
  };

  if (tool !== "all") {
    const report = await run(tool);
    if (json) writeJson(io, report);
    return "stopReason" in report && report.stopReason === "blocked" ? 1 : 0;
  }

  // Each agent sees its own evidence and edits sequentially in the same workspace.
  const reports = [];
  const skipped = [];
  const errors = [];
  let blocked = false;
  for (const host of SUPPORTED_AGENT_TOOLS) {
    if (blocked || (!runtime.runAgent && !env.AGENT_CLI && !findBinary(toolBinary(host), env))) {
      skipped.push(host);
      if (!json) io.stdout(`${host} skipped (${blocked ? "previous loop blocked" : "CLI not installed"})\n`);
      continue;
    }
    try {
      const report = await run(host);
      reports.push(report);
      blocked = "stopReason" in report && report.stopReason === "blocked";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ tool: host, message });
      // An interrupted apply may have left unverified edits in the shared checkout.
      if (mode === "loop") blocked = true;
      if (!json) io.stderr(`${host}: ${message}\n`);
    }
  }
  if (json) writeJson(io, { reports, skipped, errors });
  return blocked || errors.length || !reports.length ? 1 : 0;
}

function handleReview(args: string[], io: CliIO, runtime: LoopRuntime = {}): number {
  const env = runtime.env ?? process.env;
  const paths = resolvePaths(env);
  let repoRoot = runtime.repoRoot;
  let tool: SupportedAgentTool | undefined;
  let json = false;
  let all = false;
  let inspected = false;
  const positional: string[] = [];
  while (args.length) {
    const flag = args.shift() as string;
    if (flag === "--repo-root") repoRoot = shiftValue(args, flag);
    else if (flag === "--tool") {
      const value = shiftValue(args, flag);
      if (!validateToolName(value)) throw new CliUsageError(`Unsupported tool for review: ${value}`);
      tool = value;
    } else if (flag === "--format") {
      const value = shiftValue(args, flag);
      if (value !== "json" && value !== "text") throw new CliUsageError(`Unsupported review format: ${value}`);
      json = value === "json";
    } else if (flag === "--all") all = true;
    else if (flag === "--inspected") inspected = true;
    else if (flag.startsWith("-")) throw new CliUsageError(`Unknown review argument: ${flag}`);
    else positional.push(flag);
  }
  const [action = "list", rawId] = positional;
  if (inspected && action !== "recover") throw new CliUsageError("--inspected only applies to review recover");
  const root = improvementRoot(env, repoRoot);
  const line = (text: string) => io.stdout(`${Bun.stripANSI(text).replace(/\p{Cc}/gu, " ")}\n`);
  const print = (item: ReturnType<typeof listReviews>[number]) => {
    const rec = item.recommendation;
    line(`#${item.id} [${item.status}] ${item.tool} · ${item.project ?? root} · ${rec.title}`);
    if (item.reason) line(`  ${item.reason}`);
    for (const a of rec.actions) line(`  ${a.description} (${a.targetFiles.join(", ") || "no targets"})`);
    if (action === "show") {
      line(`  ${rec.priority} · ${rec.category} · ${item.createdAt}`);
      line(`  ${rec.rationale}`);
      if (rec.signal) line(`  Track ${rec.signal}`);
      for (const entry of rec.evidence) line(`  - ${entry}`);
    }
  };
  if (action === "list" && rawId === undefined) {
    const items = listReviews(paths, root, tool, all);
    if (json) writeJson(io, items);
    else if (!items.length) line("No matching reviews.");
    else items.forEach(print);
    return 0;
  }
  if (action !== "show" && action !== "approve" && action !== "dismiss" && action !== "reopen" && action !== "recover")
    throw new CliUsageError("Expected review list, show, approve, dismiss, reopen or recover");
  const id = Number(rawId);
  if (all || positional.length !== 2 || !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id))
    throw new CliUsageError(`review ${action} requires one positive review ID`);
  if (action === "approve") {
    const result = approveReview(id, tool, { ...runtime, repoRoot: root });
    if (json) writeJson(io, result);
    else {
      line(`#${id} [${result.state}] ${result.apply.title}`);
      line(result.apply.summary);
      if (result.apply.changedFiles.length) line(`Files: ${result.apply.changedFiles.join(", ")}`);
      for (const check of result.apply.validation) line(`  ${check.outcome} ${check.command}`);
      if (result.evaluation) line(result.evaluation.summary);
      for (const followUp of result.apply.followUps) line(followUp);
    }
    return result.state === "blocked" ? 1 : 0;
  }
  const { item } = reviewAction(paths, root, id, tool, action, inspected);
  if (json) writeJson(io, item);
  else print(item);
  return 0;
}

async function handleWatch(args: string[], io: CliIO, theme: TerminalTheme): Promise<number> {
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
        tool = shiftTelemetryToolValue(args, "--tool");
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
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  const sessionFormatter = createSessionWatchFormatter(theme);

  for await (const event of watchEvents(resolvePaths(), {
    tool,
    project,
    tail,
    pollMs,
    signal: controller.signal,
  })) {
    if (json) {
      io.stdout(`${JSON.stringify(event)}\n`);
    } else {
      io.stdout(`${resolvedView === "events" ? formatWatchedEvent(event, theme) : sessionFormatter(event)}\n`);
    }
  }

  return 0;
}

async function handleDemo(args: string[], io: CliIO, theme: TerminalTheme): Promise<number> {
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

async function handleRefreshSchemas(
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
  runtime: SchemaToolRuntime = {},
): Promise<number> {
  let tool: SupportedAgentTool | undefined;
  let json = false;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftSupportedToolValue(args, "--tool");
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new CliUsageError(`Unknown refresh-schemas argument: ${flag}`);
    }
  }

  const result = await refreshSchemaCache(tool, runtime);
  if (json) {
    writeJson(io, result);
  } else {
    io.stdout(renderRefreshSchemaResult(result, theme));
  }
  return 0;
}

async function handleValidateAgentConfig(
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
  runtime: SchemaToolRuntime = {},
): Promise<number> {
  let tool: SupportedAgentTool | undefined;
  let refresh = false;
  let json = false;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftSupportedToolValue(args, "--tool");
        break;
      case "--refresh":
        refresh = true;
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new CliUsageError(`Unknown validate-agent-config argument: ${flag}`);
    }
  }

  const report = await validateAgentConfig(tool, { ...runtime, refresh });
  if (json) {
    writeJson(io, report);
  } else {
    io.stdout(renderValidationReport(report, theme));
  }
  return report.status === "invalid" ? 1 : 0;
}

async function handleUpgradeSettings(
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
  runtime: SchemaToolRuntime = {},
): Promise<number> {
  let tool: SupportedAgentTool | undefined;
  let refresh = true;
  let format: "text" | "json" = "text";

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--tool":
        tool = shiftSupportedToolValue(args, "--tool");
        break;
      case "--refresh":
        refresh = true;
        break;
      case "--no-refresh":
        refresh = false;
        break;
      case "--format": {
        const value = shiftValue(args, "--format");
        if (value !== "text" && value !== "json") {
          throw new CliUsageError(`Unsupported upgrade-settings format: ${value}`);
        }
        format = value;
        break;
      }
      default:
        throw new CliUsageError(`Unknown upgrade-settings argument: ${flag}`);
    }
  }

  const report = await generateUpgradeSettingsReport(tool, {
    ...runtime,
    refresh,
  });
  if (format === "json") {
    writeJson(io, report);
  } else {
    io.stdout(renderUpgradeSettingsReport(report, theme));
  }
  return 0;
}

function handleInstallCodex(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  let repoRoot: string | undefined;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--json":
        json = true;
        break;
      case "--repo-root":
        repoRoot = shiftValue(args, "--repo-root");
        break;
      default:
        throw new CliUsageError(`Unknown install-codex argument: ${flag}`);
    }
  }

  const result = installCodexPlugin({ repoRoot });
  if (json) {
    writeJson(io, result);
    return 0;
  }

  io.stdout(`${theme.bold(theme.accent("Codex install scaffold is ready."))}\n`);
  io.stdout(`${theme.dim("Repo root:")} ${result.paths.repoRoot}\n`);
  io.stdout(`${theme.dim("Linked plugin source:")} ${result.paths.personalPluginPath}\n`);
  io.stdout(`${theme.dim("Updated marketplace:")} ${result.paths.personalMarketplacePath}\n`);
  io.stdout(`${theme.dim("Updated config:")} ${result.paths.codexConfigPath}\n`);
  io.stdout(`\n${theme.bold(theme.info("Changes"))}\n`);
  io.stdout(
    `- plugin link: ${result.changed.pluginLink ? theme.success("updated") : theme.muted("already current")}\n`,
  );
  io.stdout(
    `- personal marketplace: ${result.changed.marketplace ? theme.success("updated") : theme.muted("already current")}\n`,
  );
  io.stdout(`- codex config: ${result.changed.config ? theme.success("updated") : theme.muted("already current")}\n`);
  io.stdout(`\n${theme.bold(theme.info("Next"))}\n`);
  for (const step of result.manualSteps) {
    io.stdout(`- ${step}\n`);
  }
  return 0;
}

function handleInstallPi(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  let repoRoot: string | undefined;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--json":
        json = true;
        break;
      case "--repo-root":
        repoRoot = shiftValue(args, "--repo-root");
        break;
      default:
        throw new CliUsageError(`Unknown install-pi argument: ${flag}`);
    }
  }

  const result = installPiPackage({ repoRoot });
  if (json) {
    writeJson(io, result);
    return 0;
  }

  io.stdout(`${theme.bold(theme.accent("Pi install scaffold is ready."))}\n`);
  io.stdout(`${theme.dim("Repo root:")} ${result.paths.repoRoot}\n`);
  io.stdout(`${theme.dim("Updated settings:")} ${result.paths.piSettingsPath}\n`);
  io.stdout(`${theme.dim("Installed source:")} ${result.installedSource}\n`);
  io.stdout(`\n${theme.bold(theme.info("Changes"))}\n`);
  io.stdout(`- pi settings: ${result.changed.settings ? theme.success("updated") : theme.muted("already current")}\n`);
  if (result.replacedSources.length > 0) {
    io.stdout(`- replaced old Agent Smith sources: ${result.replacedSources.join(", ")}\n`);
  }
  io.stdout(`\n${theme.bold(theme.info("Next"))}\n`);
  for (const step of result.manualSteps) {
    io.stdout(`- ${step}\n`);
  }
  return 0;
}

function handleInstallGrok(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  let repoRoot: string | undefined;

  while (args.length > 0) {
    const flag = args.shift();
    switch (flag) {
      case "--json":
        json = true;
        break;
      case "--repo-root":
        repoRoot = shiftValue(args, "--repo-root");
        break;
      default:
        throw new CliUsageError(`Unknown install-grok argument: ${flag}`);
    }
  }

  const result = installGrokPlugin({ repoRoot });
  if (json) {
    writeJson(io, result);
    return 0;
  }

  io.stdout(`${theme.bold(theme.accent("Grok plugin install invoked."))}\n`);
  io.stdout(`${theme.dim("Repo root:")} ${result.paths.repoRoot}\n`);
  io.stdout(`${theme.dim("Grok plugin path:")} ${result.paths.grokPluginPath}\n`);
  if (result.paths.grokBinaryPath) {
    io.stdout(`${theme.dim("grok binary:")} ${result.paths.grokBinaryPath}\n`);
  }
  if (result.output) {
    io.stdout(`\n${theme.dim("Command output:")}\n${result.output}\n`);
  }
  io.stdout(`\n${theme.bold(theme.info("Changes"))}\n`);
  io.stdout(
    `- plugin registration: ${result.changed.pluginInstalled ? theme.success("installed/updated") : theme.muted("no change or manual step needed")}\n`,
  );
  io.stdout(`\n${theme.bold(theme.info("Next"))}\n`);
  for (const step of result.manualSteps) {
    io.stdout(`- ${step}\n`);
  }
  return result.installed || !result.paths.grokBinaryPath ? 0 : 1;
}

function handleDoctor(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--json") {
      json = true;
      continue;
    }
    throw new CliUsageError(`Unknown doctor argument: ${flag}`);
  }

  const report = runDoctor();
  if (json) {
    writeJson(io, report);
  } else {
    io.stdout(renderDoctorReport(report, theme));
  }

  return report.overallStatus === "fail" ? 1 : 0;
}

function handlePaths(args: string[], io: CliIO, theme: TerminalTheme): number {
  let json = false;
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--json") {
      json = true;
      continue;
    }
    throw new CliUsageError(`Unknown paths argument: ${flag}`);
  }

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
      return await handleRefreshSchemas(args, io, theme, runtime.schema);
    case "validate-agent-config":
    case "validate-schemas":
      return await handleValidateAgentConfig(args, io, theme, runtime.schema);
    case "upgrade-settings":
    case "update-settings":
      return await handleUpgradeSettings(args, io, theme, runtime.schema);
    case "install-codex":
      return handleInstallCodex(args, io, theme);
    case "install-pi":
      return handleInstallPi(args, io, theme);
    case "install-grok":
      return handleInstallGrok(args, io, theme);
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
