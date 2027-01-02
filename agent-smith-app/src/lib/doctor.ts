import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { isDeepStrictEqual } from "node:util";
import antigravityHooks from "../../../antigravity/hooks.json";
import {
  doctorSummary,
  findBinary,
  homeDir,
  readJsonFile,
  repoRootFromHere,
  SUPPORTED_AGENT_TOOLS,
  type SupportedAgentTool,
  toolBinary,
  toolHome,
} from "./agent-hosts";
import {
  codexPluginInstalledInCache,
  personalMarketplaceHasAgentSmith,
  resolveCodexInstallPaths,
} from "./codex-install";
import { inspectPiInstall, resolvePiInstallPaths } from "./pi-install";
import { createTerminalTheme, type TerminalTheme } from "./terminal-theme";

export type DoctorStatus = "pass" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorHostResult {
  host: SupportedAgentTool;
  binary: string;
  installed: boolean;
  binaryPath: string | null;
  status: DoctorStatus;
  summary: string;
  checks: DoctorCheck[];
}

export interface DoctorReport {
  repoRoot: string;
  overallStatus: DoctorStatus;
  hosts: DoctorHostResult[];
}

function statusRank(status: DoctorStatus): number {
  switch (status) {
    case "fail":
      return 4;
    case "warn":
      return 3;
    case "pass":
      return 2;
    case "skip":
      return 1;
  }
}

function combineStatuses(statuses: DoctorStatus[]): DoctorStatus {
  let winner: DoctorStatus = "skip";
  for (const status of statuses) {
    if (statusRank(status) > statusRank(winner)) {
      winner = status;
    }
  }
  return winner;
}

function makeCheck(id: string, label: string, ok: boolean, passDetail: string, failDetail: string): DoctorCheck {
  return {
    id,
    label,
    status: ok ? "pass" : "fail",
    detail: ok ? passDetail : failDetail,
  };
}

function makeSkipHost(host: DoctorHostResult["host"], binary: string): DoctorHostResult {
  return {
    host,
    binary,
    installed: false,
    binaryPath: null,
    status: "skip",
    summary: `${binary} is not installed; skipped host-specific validation`,
    checks: [],
  };
}

function readText(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }
  return readFileSync(path, "utf8");
}

function expandHome(input: string, env: NodeJS.ProcessEnv): string {
  if (input === "~") {
    return homeDir(env);
  }
  if (input.startsWith("~/")) {
    return join(homeDir(env), input.slice(2));
  }
  return input;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function parseCodexConfig(text: string) {
  if (!text) return null;
  try {
    return Bun.TOML.parse(text) as {
      features?: { hooks?: boolean; codex_hooks?: boolean };
      plugins?: Record<string, { enabled?: boolean }>;
      hooks?: { state?: Record<string, { trusted_hash?: string; trusted_content_hash?: string }> };
      projects?: Record<string, { trust_level?: string }>;
    };
  } catch {
    return null;
  }
}

function opencodePluginConfigured(
  configPath: string,
  pluginEntries: unknown,
  env: NodeJS.ProcessEnv,
  repoRoot: string,
): { status: DoctorStatus; detail: string } {
  if (!Array.isArray(pluginEntries)) {
    return {
      status: "fail",
      detail: "plugin must be an array in opencode.json",
    };
  }

  const configDir = dirname(configPath);
  const repoPluginDir = resolve(repoRoot, "opencode-plugin");

  for (const entry of pluginEntries) {
    if (entry === "agent-smith-opencode") {
      return {
        status: "pass",
        detail: 'opencode.json directly enables "agent-smith-opencode"',
      };
    }

    if (typeof entry !== "string") {
      continue;
    }

    let rawPath = entry.startsWith("file:") ? entry.slice(5) : entry;
    rawPath = expandHome(rawPath, env);
    const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(configDir, rawPath);

    if (!existsSync(resolvedPath)) {
      continue;
    }

    if (resolve(resolvedPath) === repoPluginDir) {
      return {
        status: "pass",
        detail: `opencode.json points directly at ${repoPluginDir}`,
      };
    }

    const directPackage = readJsonFile(join(resolvedPath, "package.json")) as {
      name?: unknown;
    } | null;
    if (directPackage?.name === "agent-smith-opencode") {
      return {
        status: "pass",
        detail: `plugin source ${resolvedPath} resolves to agent-smith-opencode`,
      };
    }

    try {
      for (const child of new Bun.Glob("*/package.json").scanSync({
        cwd: resolvedPath,
      })) {
        const pkg = readJsonFile(join(resolvedPath, child)) as {
          name?: unknown;
        } | null;
        if (pkg?.name === "agent-smith-opencode") {
          return {
            status: "pass",
            detail: `plugin source ${resolvedPath} contains agent-smith-opencode`,
          };
        }
      }
    } catch {
      // ignore scan issues
    }
  }

  return {
    status: "fail",
    detail: 'opencode.json does not point to "agent-smith-opencode" or a plugin source containing it',
  };
}

interface Inspection {
  checks: DoctorCheck[];
  ready?: boolean;
}

function detectClaude(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const home = toolHome("claude", env);
  const installedPluginsPath = join(home, "plugins", "installed_plugins.json");
  const knownMarketplacesPath = join(home, "plugins", "known_marketplaces.json");
  const settingsPath = join(home, "settings.json");
  const repoManifest = join(repoRoot, ".claude-plugin", "plugin.json");
  const repoHooks = join(repoRoot, "hooks", "hooks.json");

  const installedPlugins = readJsonFile(installedPluginsPath) as {
    plugins?: Record<string, unknown>;
  } | null;
  const knownMarketplaces = readJsonFile(knownMarketplacesPath) as {
    [key: string]: { source?: { repo?: unknown } };
  } | null;
  const settings = readJsonFile(settingsPath) as {
    enabledPlugins?: Record<string, unknown>;
  } | null;

  const pluginKey = "agent-smith@agent-smith";

  const checks: DoctorCheck[] = [
    makeCheck(
      "claude_repo_manifest",
      "Repo Claude manifest",
      existsSync(repoManifest),
      `${repoManifest} exists`,
      `${repoManifest} is missing`,
    ),
    makeCheck(
      "claude_repo_hooks",
      "Repo Claude hooks file",
      existsSync(repoHooks),
      `${repoHooks} exists`,
      `${repoHooks} is missing`,
    ),
    makeCheck(
      "claude_marketplace_known",
      "Claude marketplace source",
      knownMarketplaces?.["agent-smith"]?.source?.repo === "chetmancini/agent-smith",
      "Claude knows the agent-smith marketplace source",
      "Claude marketplace source for agent-smith is missing or points elsewhere",
    ),
    makeCheck(
      "claude_plugin_installed",
      "Claude installed plugin",
      Boolean(installedPlugins?.plugins?.[pluginKey]),
      `${pluginKey} is present in installed_plugins.json`,
      `${pluginKey} is not present in ~/.claude/plugins/installed_plugins.json`,
    ),
    makeCheck(
      "claude_plugin_enabled",
      "Claude enabled plugin",
      settings?.enabledPlugins?.[pluginKey] === true,
      `${pluginKey} is enabled in ~/.claude/settings.json`,
      `${pluginKey} is not enabled in ~/.claude/settings.json`,
    ),
  ];

  return { checks };
}

function detectCodex(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const {
    codexConfigPath: configPath,
    repoManifestPath: repoManifest,
    repoHooksPath: repoHooks,
    repoMarketplacePath: repoMarketplace,
    personalPluginPath,
    personalMarketplacePath,
  } = resolveCodexInstallPaths({ env, repoRoot });
  const configText = readText(configPath) ?? "";
  const config = parseCodexConfig(configText);
  const installSurfaceReady =
    existsSync(repoMarketplace) ||
    (existsSync(personalPluginPath) && personalMarketplaceHasAgentSmith(personalMarketplacePath));

  const checks: DoctorCheck[] = [
    makeCheck(
      "codex_repo_manifest",
      "Repo Codex manifest",
      existsSync(repoManifest),
      `${repoManifest} exists`,
      `${repoManifest} is missing`,
    ),
    makeCheck(
      "codex_repo_hooks",
      "Repo Codex hooks file",
      existsSync(repoHooks),
      `${repoHooks} exists`,
      `${repoHooks} is missing`,
    ),
    makeCheck(
      "codex_plugin_install_surface",
      "Codex plugin marketplace",
      installSurfaceReady,
      existsSync(repoMarketplace)
        ? `${repoMarketplace} is available for repo-scoped install`
        : `${personalMarketplacePath} points to ${personalPluginPath}`,
      `Add a repo marketplace at ${repoMarketplace} or run agent-smith install-codex`,
    ),
    makeCheck(
      "codex_plugin_installed",
      "Installed Codex plugin",
      codexPluginInstalledInCache(env),
      "Agent Smith is installed for Codex",
      "Agent Smith is not installed yet; open the Plugin Directory and install it from the marketplace",
    ),
    makeCheck(
      "codex_config_present",
      "Codex user config",
      configText.length > 0,
      `${configPath} exists`,
      `${configPath} is missing`,
    ),
    makeCheck(
      "codex_hooks_enabled",
      "Codex hooks feature",
      config !== null && (config.features?.hooks ?? config.features?.codex_hooks ?? true),
      "Hooks enabled by configuration or default. Check /hooks for trust status.",
      "Check [features].hooks and TOML syntax in ~/.codex/config.toml",
    ),
    makeCheck(
      "codex_repo_trusted",
      "Trusted repo checkout",
      config?.projects?.[repoRoot]?.trust_level === "trusted",
      `${repoRoot} is trusted in ~/.codex/config.toml`,
      `${repoRoot} is not marked trusted in ~/.codex/config.toml`,
    ),
  ];

  return { checks };
}

function geminiExtensionConfigured(
  installPath: string,
  installPayload: unknown,
  repoRoot: string,
): { status: DoctorStatus; detail: string } {
  if (!installPayload || typeof installPayload !== "object" || Array.isArray(installPayload)) {
    return {
      status: "fail",
      detail: `${installPath} is missing or invalid JSON`,
    };
  }

  const source = (installPayload as { source?: unknown }).source;
  if (typeof source !== "string" || source.trim().length === 0) {
    return {
      status: "fail",
      detail: `${installPath} does not record an extension source path`,
    };
  }

  const repoExtensionDir = resolve(repoRoot, "gemini-extension");
  const configuredSource = resolve(source);
  if (configuredSource !== repoExtensionDir) {
    return {
      status: "fail",
      detail: `Gemini points at ${configuredSource}, not ${repoExtensionDir}`,
    };
  }

  const installType = (installPayload as { type?: unknown }).type;
  const installMode = typeof installType === "string" && installType.trim().length > 0 ? installType : "install";
  return {
    status: "pass",
    detail: `Gemini ${installMode} source points at ${repoExtensionDir}`,
  };
}

function detectGemini(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const repoManifest = join(repoRoot, "gemini-extension", "gemini-extension.json");
  const repoHooks = join(repoRoot, "gemini-extension", "hooks", "hooks.json");
  const installPath = join(toolHome("gemini", env), "extensions", "agent-smith", ".gemini-extension-install.json");
  const installCheck = geminiExtensionConfigured(installPath, readJsonFile(installPath), repoRoot);

  const checks: DoctorCheck[] = [
    makeCheck(
      "gemini_repo_manifest",
      "Repo Gemini extension manifest",
      existsSync(repoManifest),
      `${repoManifest} exists`,
      `${repoManifest} is missing`,
    ),
    makeCheck(
      "gemini_repo_hooks",
      "Repo Gemini hooks file",
      existsSync(repoHooks),
      `${repoHooks} exists`,
      `${repoHooks} is missing`,
    ),
    {
      id: "gemini_extension_installed",
      label: "Gemini extension link",
      status: installCheck.status,
      detail:
        installCheck.status === "pass"
          ? installCheck.detail
          : `${installCheck.detail}; run \`gemini extensions link ./gemini-extension\` from the repo root`,
    },
  ];

  return { checks };
}

function detectAntigravity(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const path = join(homeDir(env), ".gemini/config/hooks.json");
  const hooks = readJsonFile(path) as Record<string, unknown> | null;
  const executable = join(repoRoot, "agent-smith-blood/agent-smith");
  const quoted = `'${executable.replaceAll("'", "'\\''")}'`;
  const expected = JSON.parse(
    JSON.stringify(antigravityHooks).replaceAll("__SMITH_NATIVE_EXECUTABLE__", () =>
      JSON.stringify(quoted).slice(1, -1),
    ),
  );
  const ok = isExecutable(executable) && isDeepStrictEqual(hooks?.["agent-smith"], expected);
  const check = makeCheck(
    "antigravity_hooks",
    "Antigravity CLI hooks",
    ok,
    `Native hooks registered in ${path}`,
    `Missing or stale native hooks in ${path}. Run \`agent-smith install-antigravity\``,
  );
  return { checks: [check] };
}

function detectGrok(repoRoot: string): Inspection {
  const repoHooks = join(repoRoot, ".grok", "hooks", "hooks.json");
  const repoPluginDir = join(repoRoot, "grok-plugin");
  const repoPluginManifest = join(repoPluginDir, "plugin.json");
  const hasHooks = existsSync(repoHooks);

  const checks: DoctorCheck[] = [
    makeCheck(
      "grok_repo_hooks",
      "Repo Grok hooks file",
      hasHooks,
      `${repoHooks} exists (project hooks for Grok)`,
      `${repoHooks} is missing; run \`agent-smith install-grok\` (or \`make grok-install\`) or ensure .grok/hooks/hooks.json for telemetry`,
    ),
    makeCheck(
      "grok_repo_plugin",
      "Repo Grok plugin dir",
      existsSync(repoPluginDir),
      `${repoPluginDir} exists for grok plugin install`,
      `${repoPluginDir} is missing (optional; .grok/hooks/ + .grok/skills/ suffice for project use; run install-grok for cross-project plugin)`,
    ),
  ];

  // If plugin manifest exists, note it (optional for now)
  if (existsSync(repoPluginManifest)) {
    checks.push(
      makeCheck("grok_repo_plugin_manifest", "Repo Grok plugin manifest", true, `${repoPluginManifest} exists`, ""),
    );
  }

  return { checks, ready: hasHooks };
}

function openCodeAdapter(home: string, root: string, adapter: string) {
  try {
    const lines = new Set(
      readText(adapter)
        ?.split("\n")
        .map((line) => line.trim()),
    );
    const entry = join(root, "opencode-plugin/dist/index.js");
    return (
      lines.has('id: "agent-smith",') &&
      lines.has("const { AgentSmithPlugin } = await import(pathToFileURL(entry).href)") &&
      (lines.has(`const entry = "${entry}"`) ||
        (entry.startsWith(`${home}/`) &&
          lines.has(`const entry = join(homedir(), "${entry.slice(home.length + 1)}")`))) &&
      existsSync(entry)
    );
  } catch {
    return false;
  }
}

function detectOpenCode(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const home = homeDir(env);
  const configPath = join(toolHome("opencode", env), "opencode.json");
  const config = readJsonFile(configPath) as { plugin?: unknown } | null;
  const repoPackagePath = join(repoRoot, "opencode-plugin", "package.json");
  const repoPackage = readJsonFile(repoPackagePath) as { name?: unknown } | null;
  const adapter = join(home, ".config/opencode/plugins/agent-smith/index.js");
  const discovered = openCodeAdapter(home, repoRoot, adapter);
  const optional = discovered && !existsSync(configPath);
  const valid =
    config &&
    typeof config === "object" &&
    !Array.isArray(config) &&
    (config.plugin == null || Array.isArray(config.plugin));
  const pluginCheck =
    discovered && (optional || valid)
      ? { status: "pass" as const, detail: `OpenCode discovers the local Agent Smith adapter at ${adapter}` }
      : config
        ? opencodePluginConfigured(configPath, config.plugin, env, repoRoot)
        : {
            status: "fail" as const,
            detail: `${configPath} is missing or invalid JSON`,
          };

  const checks: DoctorCheck[] = [
    makeCheck(
      "opencode_repo_package",
      "Repo OpenCode package",
      repoPackage?.name === "agent-smith-opencode",
      `${repoPackagePath} exposes agent-smith-opencode`,
      `${repoPackagePath} is missing or does not declare agent-smith-opencode`,
    ),
    makeCheck(
      "opencode_config_present",
      "OpenCode user config",
      optional || Boolean(config),
      optional ? "Local adapter requires no opencode.json" : `${configPath} exists`,
      `${configPath} is missing or invalid JSON`,
    ),
    {
      id: "opencode_plugin_configured",
      label: "OpenCode plugin configuration",
      status: pluginCheck.status,
      detail: pluginCheck.detail,
    },
  ];

  return { checks };
}

function detectPi(repoRoot: string, env: NodeJS.ProcessEnv): Inspection {
  const paths = resolvePiInstallPaths({ env, repoRoot });
  const installInspection = inspectPiInstall(paths);
  const {
    repoExtensionPath: repoExtension,
    repoSchemaPath: repoSchema,
    repoCommandsPath: repoCommands,
    repoSkillsPath: repoSkills,
  } = paths;
  const packageCheck =
    installInspection.error !== null
      ? makeCheck("pi_package_installed", "Pi package install", false, "", installInspection.error)
      : makeCheck(
          "pi_package_installed",
          "Pi package install",
          installInspection.currentRepoInstalled,
          `${installInspection.settingsPath} installs ${installInspection.installedSource}`,
          installInspection.otherAgentSmithSources.length > 0
            ? `${installInspection.settingsPath} points Agent Smith at ${installInspection.otherAgentSmithSources.join(", ")} instead of ${repoRoot}`
            : `${installInspection.settingsPath} does not install this Agent Smith checkout`,
        );

  const checks: DoctorCheck[] = [
    makeCheck(
      "pi_repo_extension",
      "Repo Pi extension",
      existsSync(repoExtension),
      `${repoExtension} exists`,
      `${repoExtension} is missing`,
    ),
    makeCheck(
      "pi_repo_schema",
      "Bundled Pi settings schema",
      existsSync(repoSchema),
      `${repoSchema} exists`,
      `${repoSchema} is missing`,
    ),
    makeCheck(
      "pi_repo_commands",
      "Repo Agent Smith prompts",
      existsSync(repoCommands),
      `${repoCommands} exists for Pi prompt discovery`,
      `${repoCommands} is missing`,
    ),
    makeCheck(
      "pi_repo_skills",
      "Repo Agent Smith skills",
      existsSync(repoSkills),
      `${repoSkills} exists for Pi skill discovery`,
      `${repoSkills} is missing`,
    ),
    packageCheck,
  ];

  return { checks };
}

const inspectors: Record<SupportedAgentTool, (root: string, env: NodeJS.ProcessEnv) => Inspection> = {
  claude: detectClaude,
  gemini: detectGemini,
  codex: detectCodex,
  opencode: detectOpenCode,
  pi: detectPi,
  grok: detectGrok,
  antigravity: detectAntigravity,
};

export function runDoctor(options?: { repoRoot?: string; env?: NodeJS.ProcessEnv }): DoctorReport {
  const env = options?.env ?? process.env;
  const repoRoot = options?.repoRoot ?? repoRootFromHere(env);
  const hosts = SUPPORTED_AGENT_TOOLS.map((host) => {
    const binary = toolBinary(host);
    const binaryPath = findBinary(binary, env);
    if (!binaryPath) return makeSkipHost(host, binary);
    const { checks, ready } = inspectors[host](repoRoot, env);
    const status = combineStatuses(checks.map((check) => check.status));
    const summary = doctorSummary(host, ready ?? status === "pass");
    return { host, binary, installed: true, binaryPath, status, summary, checks };
  });
  const overallStatus = combineStatuses(hosts.map((host) => host.status));

  return {
    repoRoot,
    overallStatus,
    hosts,
  };
}

export function healthRegistration(host: DoctorHostResult, root: string) {
  if (host.status !== "pass") return host.status;
  const home = homeDir(process.env);
  if (host.host === "codex") {
    const cfg = parseCodexConfig(readText(join(home, ".codex/config.toml")) ?? "");
    if (cfg?.plugins?.["agent-smith@local-personal-plugins"]?.enabled === false) return "fail";
    const pre = cfg?.hooks?.state?.["agent-smith@local-personal-plugins:.codex/hooks.json:pre_tool_use:0:0"];
    if (!pre?.trusted_hash && !pre?.trusted_content_hash) return "review-hooks";
  }
  if (host.host === "grok") {
    const registry = readJsonFile(join(home, ".grok/installed-plugins/registry.json")) as {
      repos?: Record<string, { kind?: { type?: string; source_path?: string }; plugins?: Record<string, unknown> }>;
    } | null;
    const installed = Object.values(registry?.repos ?? {}).filter((repo) => repo?.plugins?.["agent-smith"] != null);
    const [repo] = installed;
    if (
      installed.length !== 1 ||
      repo.kind?.type !== "Local" ||
      repo.kind.source_path !== join(root, "grok-plugin") ||
      Object.keys(repo.plugins ?? {}).length !== 1
    )
      return "unverified";
  }
  return "pass";
}

function doctorStatusTone(status: DoctorStatus): "success" | "warning" | "danger" | "muted" {
  switch (status) {
    case "pass":
      return "success";
    case "warn":
      return "warning";
    case "fail":
      return "danger";
    case "skip":
      return "muted";
  }
}

export function renderDoctorReport(report: DoctorReport, theme: TerminalTheme = createTerminalTheme()): string {
  const lines: string[] = [];
  lines.push(
    `${theme.bold(theme.accent("Agent Smith Doctor"))} ${theme.tone(`(${report.overallStatus})`, doctorStatusTone(report.overallStatus))}`,
  );
  lines.push(`${theme.dim("Repo root:")} ${report.repoRoot}`);

  for (const host of report.hosts) {
    lines.push("");
    lines.push(`${theme.accent(host.host)}: ${theme.tone(host.status, doctorStatusTone(host.status))}`);
    lines.push(`  ${theme.dim("binary:")} ${host.binaryPath ?? "not installed"}`);
    lines.push(`  ${theme.dim("summary:")} ${host.summary}`);
    for (const check of host.checks) {
      lines.push(
        `  - ${theme.tone(`[${check.status}]`, doctorStatusTone(check.status))} ${check.label}: ${check.detail}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
