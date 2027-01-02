import type { SupportedAgentTool } from "../lib/agent-hosts";
import {
  generateUpgradeSettingsReport,
  refreshSchemaCache,
  renderRefreshSchemaResult,
  renderUpgradeSettingsReport,
  renderValidationReport,
  type SchemaToolRuntime,
  validateAgentConfig,
} from "../lib/schema-tools";
import type { TerminalTheme } from "../lib/terminal-theme";
import { type CliIO, CliUsageError, jsonFormat, shiftSupportedToolValue, writeJson } from "./options";

export async function handleSchema(
  command: "refresh-schemas" | "validate-agent-config" | "upgrade-settings",
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
  runtime: SchemaToolRuntime = {},
): Promise<number> {
  let tool: SupportedAgentTool | undefined;
  let refresh = command === "upgrade-settings";
  let json = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--tool") tool = shiftSupportedToolValue(args, flag);
    else if (flag === "--json" && command !== "upgrade-settings") json = true;
    else if (flag === "--format" && command === "upgrade-settings") json = jsonFormat(args, command);
    else if (flag === "--refresh" && command !== "refresh-schemas") refresh = true;
    else if (flag === "--no-refresh" && command === "upgrade-settings") refresh = false;
    else throw new CliUsageError(`Unknown ${command} argument: ${flag}`);
  }

  if (command === "refresh-schemas") {
    const result = await refreshSchemaCache(tool, runtime);
    if (json) writeJson(io, result);
    else io.stdout(renderRefreshSchemaResult(result, theme));
    return 0;
  }
  if (command === "upgrade-settings") {
    const report = await generateUpgradeSettingsReport(tool, { ...runtime, refresh });
    if (json) writeJson(io, report);
    else io.stdout(renderUpgradeSettingsReport(report, theme));
    return 0;
  }
  const report = await validateAgentConfig(tool, { ...runtime, refresh });
  if (json) writeJson(io, report);
  else io.stdout(renderValidationReport(report, theme));
  return report.status === "invalid" ? 1 : 0;
}
