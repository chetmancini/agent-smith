import { installCodexPlugin } from "../lib/codex-install";
import { installGrokPlugin } from "../lib/grok-install";
import { installPiPackage } from "../lib/pi-install";
import type { TerminalTheme } from "../lib/terminal-theme";
import { type CliIO, CliUsageError, shiftValue, writeJson } from "./options";

export function handleInstall(
  command: "install-codex" | "install-pi" | "install-grok",
  args: string[],
  io: CliIO,
  theme: TerminalTheme,
): number {
  let repoRoot: string | undefined;
  let json = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--json") json = true;
    else if (flag === "--repo-root") repoRoot = shiftValue(args, flag);
    else throw new CliUsageError(`Unknown ${command} argument: ${flag}`);
  }

  const next = (steps: string[]) => {
    io.stdout(`\n${theme.bold(theme.info("Next"))}\n`);
    for (const step of steps) io.stdout(`- ${step}\n`);
  };
  const heading = (title: string, root: string) => {
    io.stdout(`${theme.bold(theme.accent(title))}\n`);
    io.stdout(`${theme.dim("Repo root:")} ${root}\n`);
  };
  const change = (name: string, changed: boolean) => {
    io.stdout(`- ${name}: ${changed ? theme.success("updated") : theme.muted("already current")}\n`);
  };
  const changes = () => io.stdout(`\n${theme.bold(theme.info("Changes"))}\n`);

  if (command === "install-codex") {
    const result = installCodexPlugin({ repoRoot });
    if (json) writeJson(io, result);
    else {
      heading("Codex install scaffold is ready.", result.paths.repoRoot);
      io.stdout(`${theme.dim("Linked plugin source:")} ${result.paths.personalPluginPath}\n`);
      io.stdout(`${theme.dim("Updated marketplace:")} ${result.paths.personalMarketplacePath}\n`);
      io.stdout(`${theme.dim("Updated config:")} ${result.paths.codexConfigPath}\n`);
      changes();
      change("plugin link", result.changed.pluginLink);
      change("personal marketplace", result.changed.marketplace);
      change("codex config", result.changed.config);
      next(result.manualSteps);
    }
    return 0;
  }
  if (command === "install-pi") {
    const result = installPiPackage({ repoRoot });
    if (json) writeJson(io, result);
    else {
      heading("Pi install scaffold is ready.", result.paths.repoRoot);
      io.stdout(`${theme.dim("Updated settings:")} ${result.paths.piSettingsPath}\n`);
      io.stdout(`${theme.dim("Installed source:")} ${result.installedSource}\n`);
      changes();
      change("pi settings", result.changed.settings);
      if (result.replacedSources.length)
        io.stdout(`- replaced old Agent Smith sources: ${result.replacedSources.join(", ")}\n`);
      next(result.manualSteps);
    }
    return 0;
  }

  const result = installGrokPlugin({ repoRoot });
  if (json) {
    writeJson(io, result);
    return 0;
  }

  heading("Grok plugin install invoked.", result.paths.repoRoot);
  io.stdout(`${theme.dim("Grok plugin path:")} ${result.paths.grokPluginPath}\n`);
  if (result.paths.grokBinaryPath) {
    io.stdout(`${theme.dim("grok binary:")} ${result.paths.grokBinaryPath}\n`);
  }
  if (result.output) {
    io.stdout(`\n${theme.dim("Command output:")}\n${result.output}\n`);
  }
  changes();
  io.stdout(
    `- plugin registration: ${result.changed.pluginInstalled ? theme.success("installed/updated") : theme.muted("no change or manual step needed")}\n`,
  );
  next(result.manualSteps);
  return result.installed || !result.paths.grokBinaryPath ? 0 : 1;
}
