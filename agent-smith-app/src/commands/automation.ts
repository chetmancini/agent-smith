import {
  type SupportedAgentTool,
  validateToolName,
  improvementRoot,
  findBinary,
  toolBinary,
  SUPPORTED_AGENT_TOOLS,
} from "../lib/agent-hosts";
import { listReviews, reviewAction } from "../lib/review-queue";
import { approveReview, type LoopFilters, type LoopRuntime, renderLoopReport, runImprovementLoop } from "../lib/loop";
import { resolvePaths } from "../lib/paths";
import { generateImprovementReport, renderImprovementReport } from "../lib/recommendations";
import type { ImproveRuntime } from "../lib/recommendations";
import type { TerminalTheme } from "../lib/terminal-theme";
import { type CliIO, CliUsageError, jsonFormat, shiftValue, writeJson } from "./options";

export async function handleImprovement(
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
      case "--format":
        json = jsonFormat(args, mode);
        break;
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

export function handleReview(args: string[], io: CliIO, runtime: LoopRuntime = {}): number {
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
    } else if (flag === "--format") json = jsonFormat(args, "review");
    else if (flag === "--all") all = true;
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
