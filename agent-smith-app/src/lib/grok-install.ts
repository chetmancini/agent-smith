import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { findBinary, repoRootFromHere } from "./agent-hosts";

const GROK_PLUGIN_SUBDIR = "grok-plugin";

export interface GrokInstallPaths {
  repoRoot: string;
  grokPluginPath: string;
  grokBinaryPath: string | null;
}

export interface GrokInstallResult {
  paths: GrokInstallPaths;
  changed: {
    pluginInstalled: boolean;
  };
  installed: boolean;
  output: string;
  manualSteps: string[];
}

export function resolveGrokInstallPaths(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; repoRoot?: string } = {},
): GrokInstallPaths {
  const env = options.env ?? process.env;
  const repoRoot = resolve(options.repoRoot ?? repoRootFromHere(env));
  const grokPluginPath = join(repoRoot, GROK_PLUGIN_SUBDIR);
  const grokBinaryPath = findBinary("grok", env);

  return {
    repoRoot,
    grokPluginPath,
    grokBinaryPath,
  };
}

export function installGrokPlugin(
  options: { env?: NodeJS.ProcessEnv; cwd?: string; repoRoot?: string } = {},
): GrokInstallResult {
  const paths = resolveGrokInstallPaths(options);
  const { grokPluginPath, grokBinaryPath } = paths;

  const manualSteps: string[] = [
    "Start (or restart) a Grok session.",
    "If this is the first time hooks are seen for the project, trust it via the prompts, `/hooks-trust`, or the hooks modal (Ctrl+L).",
    "Run `make app-doctor` (or `agent-smith doctor`) to verify integration.",
    "Use `/plugins list` or `/skills` inside Grok to confirm Agent Smith components are loaded.",
  ];

  if (!existsSync(grokPluginPath)) {
    return {
      paths,
      changed: { pluginInstalled: false },
      installed: false,
      output: "",
      manualSteps: [`grok-plugin directory missing at ${grokPluginPath}`, ...manualSteps],
    };
  }

  if (!existsSync(join(grokPluginPath, "plugin.json"))) {
    return {
      paths,
      changed: { pluginInstalled: false },
      installed: false,
      output: "",
      manualSteps: [`grok-plugin manifest missing at ${join(grokPluginPath, "plugin.json")}`, ...manualSteps],
    };
  }

  let installed = false;
  let output = "";
  let changed = { pluginInstalled: false };

  if (grokBinaryPath) {
    const result = spawnSync(grokBinaryPath, ["plugin", "install", grokPluginPath, "--trust"], {
      encoding: "utf8",
      cwd: paths.repoRoot,
      env: { ...process.env, ...options.env },
    });

    output = (result.stdout ?? "") + (result.stderr ?? "");
    const success = result.status === 0 || /installed|already/i.test(output);
    installed = success;
    changed = { pluginInstalled: success && !/already/i.test(output) };
  } else {
    output = "grok binary not found in PATH; run the install command manually.";
    manualSteps.unshift("Install the grok CLI if not already present (see https://x.ai/cli).");
  }

  if (!grokBinaryPath) {
    manualSteps.unshift(`grok plugin install ${grokPluginPath} --trust`);
  }

  return {
    paths,
    changed,
    installed,
    output: output.trim(),
    manualSteps,
  };
}
