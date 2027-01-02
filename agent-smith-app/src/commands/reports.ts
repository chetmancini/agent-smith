import type { DashboardFormat, Scope } from "../lib/dashboard/model";
import { openDashboard, writeDashboard } from "../lib/dashboard/output";
import { resolvePaths } from "../lib/paths";
import { generateReport, renderTextReport } from "../lib/report";
import type { TerminalTheme } from "../lib/terminal-theme";
import { type CliIO, CliUsageError, parseInteger, shiftValue, writeJson } from "./options";

export const openUsage = "agent-smith open [--live] [--tool TOOL] [--project NAME] [--days N] [--include-details]";

export function handleReport(
  command: "report" | "dashboard" | "open",
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
): number | Promise<number> {
  let live = false;
  const dashboard = command !== "report";
  const scope: Scope = {};
  let format: DashboardFormat | undefined;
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
          `${openUsage}\nOpen a fresh offline dashboard in your default browser. The private HTML file stays in the system temporary directory. Use --live to monitor local events until Ctrl+C.\n`,
        );
        return 0;
      case "--tool":
        scope.tool = shiftValue(args, flag);
        continue;
      case "--project":
        scope.project = shiftValue(args, flag);
        continue;
      case "--live":
        if (command !== "open") break;
        live = true;
        continue;
      case "--format": {
        if (command === "open") break;
        const value = shiftValue(args, flag);
        if (value !== "text" && value !== "json" && value !== "html")
          throw new CliUsageError(`Unsupported ${command} format: ${value}`);
        format = value;
        continue;
      }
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

  if (command === "open") return openDashboard(scope, live, io, details);
  return writeDashboard(scope, details, format, output, io, theme);
}
