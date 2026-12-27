import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import piSchema from "../../../schemas/pi-settings.schema.json";
import grokSchema from "../../../schemas/grok-config.schema.json";

export type SupportedAgentTool = (typeof SUPPORTED_AGENT_TOOLS)[number];

export interface SchemaMetadata {
  tool: SupportedAgentTool;
  schema_url: string;
  schema_path: string;
  fetched_at: string;
}

type FetchLike = (input: string) => Promise<Response>;

export const SUPPORTED_AGENT_TOOLS = ["claude", "gemini", "codex", "opencode", "pi", "grok", "antigravity"] as const;

export function toolBinary(tool: SupportedAgentTool): string {
  return tool === "antigravity" ? "agy" : tool;
}

const PI_BUNDLED_SCHEMA_SOURCE = "bundled://schemas/pi-settings.schema.json";

export function findAgentSmithRepoRoot(startDir: string): string | null {
  let current = resolve(startDir);

  while (true) {
    if (existsSync(join(current, "agent-smith-app", "package.json"))) {
      return current;
    }

    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function repoRootFromHere(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGENT_SMITH_REPO_ROOT;
  if (typeof override === "string" && override.trim().length > 0) {
    return resolve(override);
  }

  const currentFile = fileURLToPath(import.meta.url);
  const repoRoot = findAgentSmithRepoRoot(dirname(currentFile)) ?? findAgentSmithRepoRoot(process.cwd());
  if (repoRoot) {
    return repoRoot;
  }

  return resolve(dirname(currentFile), "..", "..", "..");
}

export function improvementRoot(env: NodeJS.ProcessEnv, override?: string): string {
  return resolve(override || env.AGENT_SMITH_REPO_ROOT || process.cwd());
}

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME ?? homedir();
}

export function geminiHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return typeof env.GEMINI_CLI_HOME === "string" && env.GEMINI_CLI_HOME.length > 0
    ? env.GEMINI_CLI_HOME
    : join(homeDir(env), ".gemini");
}

export function findBinary(binary: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const pathValue = env.PATH ?? "";
  for (const entry of pathValue.split(":")) {
    if (!entry) {
      continue;
    }

    const candidate = join(entry, binary);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // keep scanning
    }
  }

  return null;
}

export function validateToolName(tool: string): tool is SupportedAgentTool {
  return SUPPORTED_AGENT_TOOLS.includes(tool as SupportedAgentTool);
}

export function toolConfigCandidates(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string[] {
  const home = homeDir(env);

  switch (tool) {
    case "claude":
      return [
        join(home, ".claude", "settings.json"),
        join(home, ".claude", "settings.local.json"),
        join(cwd, ".claude", "settings.json"),
        join(cwd, ".claude", "settings.local.json"),
      ];
    case "antigravity":
      return [join(home, ".gemini", "antigravity-cli", "settings.json")];
    case "gemini":
      return [join(geminiHomeDir(env), "settings.json"), join(cwd, ".gemini", "settings.json")];
    case "codex":
      return [join(env.CODEX_HOME || join(home, ".codex"), "config.toml"), join(cwd, ".codex", "config.toml")];
    case "opencode":
      return [join(home, ".config", "opencode", "opencode.json"), join(cwd, "opencode.json")];
    case "pi":
      return [join(home, ".pi", "agent", "settings.json"), join(cwd, ".pi", "settings.json")];
    case "grok":
      return [join(home, ".grok", "config.toml"), join(cwd, ".grok", "config.toml")];
  }
}

export function existingToolConfigs(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string[] {
  return toolConfigCandidates(tool, env, cwd).filter((candidate) => existsSync(candidate));
}

export function firstExistingToolConfig(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string | null {
  return existingToolConfigs(tool, env, cwd)[0] ?? null;
}

export function detectTool(
  explicitTool?: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): SupportedAgentTool {
  if (explicitTool) {
    if (validateToolName(explicitTool)) {
      return explicitTool;
    }
    throw new Error(`unsupported tool '${explicitTool}'`);
  }

  const envTool = env.AGENT_SMITH_TOOL;
  if (envTool) {
    if (validateToolName(envTool)) {
      return envTool;
    }
    throw new Error(`unsupported AGENT_SMITH_TOOL '${envTool}'`);
  }

  const configuredTools = SUPPORTED_AGENT_TOOLS.filter((tool) => existingToolConfigs(tool, env, cwd).length > 0);
  if (configuredTools.length === 1) {
    return configuredTools[0];
  }

  const cliTools = SUPPORTED_AGENT_TOOLS.filter((tool) => findBinary(toolBinary(tool), env) !== null);
  if (cliTools.length === 1) {
    return cliTools[0];
  }

  throw new Error(
    "unable to infer which agent to inspect. Set AGENT_SMITH_TOOL=claude, AGENT_SMITH_TOOL=gemini, AGENT_SMITH_TOOL=codex, AGENT_SMITH_TOOL=opencode, AGENT_SMITH_TOOL=pi, AGENT_SMITH_TOOL=grok, or AGENT_SMITH_TOOL=antigravity.",
  );
}

export function schemaUrl(tool: SupportedAgentTool): string {
  switch (tool) {
    case "claude":
      return "https://json.schemastore.org/claude-code-settings.json";
    case "antigravity":
      return "https://antigravity.google/schemas/v1/settings.json";
    case "gemini":
      return "https://raw.githubusercontent.com/google-gemini/gemini-cli/main/schemas/settings.schema.json";
    case "codex":
      return "https://developers.openai.com/codex/config-schema.json";
    case "opencode":
      return "https://opencode.ai/config.json";
    case "pi":
      return PI_BUNDLED_SCHEMA_SOURCE;
    case "grok":
      // Grok uses TOML config; no public JSON schema published at time of integration.
      // Schema-backed validation/upgrade can be added later if a schema becomes available.
      return "bundled://schemas/grok-config.schema.json";
  }
}

export function toolLabel(tool: SupportedAgentTool): string {
  switch (tool) {
    case "claude":
      return "Claude Code";
    case "antigravity":
      return "Antigravity CLI";
    case "gemini":
      return "Gemini CLI";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "grok":
      return "Grok";
  }
}

export function schemaCachePath(tool: SupportedAgentTool, env: NodeJS.ProcessEnv = process.env): string {
  const base = join(homeDir(env), ".config", "agent-smith", "schemas");
  switch (tool) {
    case "claude":
      return join(base, "claude-code-settings.schema.json");
    case "antigravity":
      return join(base, "antigravity-cli-settings.schema.json");
    case "gemini":
      return join(base, "gemini-cli-settings.schema.json");
    case "codex":
      return join(base, "codex-config.schema.json");
    case "opencode":
      return join(base, "opencode-config.schema.json");
    case "pi":
      return join(base, "pi-settings.schema.json");
    case "grok":
      return join(base, "grok-config.schema.json");
  }
}

export function modelsDevSchemaCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(homeDir(env), ".config", "agent-smith", "schemas", "models-dev-model.schema.json");
}

export function schemaMetadataPath(tool: SupportedAgentTool, env: NodeJS.ProcessEnv = process.env): string {
  const base = join(homeDir(env), ".config", "agent-smith", "schemas");
  switch (tool) {
    case "claude":
      return join(base, "claude-code-settings.schema.metadata.json");
    case "antigravity":
      return join(base, "antigravity-cli-settings.schema.metadata.json");
    case "gemini":
      return join(base, "gemini-cli-settings.schema.metadata.json");
    case "codex":
      return join(base, "codex-config.schema.metadata.json");
    case "opencode":
      return join(base, "opencode-config.schema.metadata.json");
    case "pi":
      return join(base, "pi-settings.schema.metadata.json");
    case "grok":
      return join(base, "grok-config.schema.metadata.json");
  }
}

export function readJsonFile(path: string): unknown | null {
  if (!existsSync(path)) {
    return null;
  }

  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function readSchemaMetadata(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
): SchemaMetadata | null {
  const payload = readJsonFile(schemaMetadataPath(tool, env));
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const candidate = payload as Partial<SchemaMetadata>;
  if (
    candidate.tool !== tool ||
    typeof candidate.schema_url !== "string" ||
    typeof candidate.schema_path !== "string" ||
    typeof candidate.fetched_at !== "string"
  ) {
    return null;
  }

  return candidate as SchemaMetadata;
}

function validateSchemaBody(body: string, name: string): void {
  try {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return;
  } catch {
    // Keep the previous cache intact on an invalid response.
  }
  throw new Error(`invalid schema response for ${name}`);
}

export async function ensureSchemaCached(
  tool: SupportedAgentTool,
  options: {
    env?: NodeJS.ProcessEnv;
    refresh?: boolean;
    fetchImpl?: FetchLike;
    now?: () => Date;
  } = {},
): Promise<{ schemaPath: string; metadataPath: string }> {
  const env = options.env ?? process.env;
  const schemaPath = schemaCachePath(tool, env);
  const metadataPath = schemaMetadataPath(tool, env);
  mkdirSync(dirname(schemaPath), { recursive: true, mode: 0o700 });
  const modelsDevPath = modelsDevSchemaCachePath(env);

  if (!options.refresh && existsSync(schemaPath) && (tool !== "opencode" || existsSync(modelsDevPath))) {
    return { schemaPath, metadataPath };
  }

  const url = schemaUrl(tool);
  if (tool === "pi" || tool === "grok") {
    const schema = tool === "pi" ? piSchema : grokSchema;
    writeFileSync(schemaPath, JSON.stringify(schema, null, 2), { mode: 0o600 });
  } else {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchImpl(url);
    if (!response.ok) {
      throw new Error(`failed to fetch schema for ${tool}: ${response.status} ${response.statusText}`);
    }

    const body = await response.text();
    validateSchemaBody(body, tool);
    if (tool === "opencode") {
      const modelsResponse = await fetchImpl("https://models.dev/model-schema.json");
      if (!modelsResponse.ok) {
        throw new Error(
          `failed to fetch models.dev schema for ${tool}: ${modelsResponse.status} ${modelsResponse.statusText}`,
        );
      }

      const models = await modelsResponse.text();
      validateSchemaBody(models, "models.dev");
      writeFileSync(modelsDevPath, models, { mode: 0o600 });
    }
    writeFileSync(schemaPath, body, { mode: 0o600 });
  }

  writeFileSync(
    metadataPath,
    `${JSON.stringify(
      {
        tool,
        schema_url: url,
        schema_path: schemaPath,
        fetched_at: (options.now ?? (() => new Date()))().toISOString(),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  return { schemaPath, metadataPath };
}
