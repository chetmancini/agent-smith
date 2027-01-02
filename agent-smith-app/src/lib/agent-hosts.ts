import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import piSchema from "../../../schemas/pi-settings.schema.json";
import grokSchema from "../../../schemas/grok-config.schema.json";
import hosts from "../../../scripts/lib/agent-hosts.json";

export type SupportedAgentTool = keyof typeof hosts;
export const SUPPORTED_AGENT_TOOLS = Object.keys(hosts) as readonly SupportedAgentTool[];

export interface SchemaMetadata {
  tool: SupportedAgentTool;
  schema_url: string;
  schema_path: string;
  fetched_at: string;
}

type FetchLike = (input: string) => Promise<Response>;

export function toolBinary(tool: SupportedAgentTool): string {
  return hosts[tool].binary;
}

export function findAgentSmithRepoRoot(startDir: string, markers = ["agent-smith-app/package.json"]): string | null {
  let current = resolve(startDir);
  while (true) {
    if (markers.every((marker) => existsSync(join(current, marker)))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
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

export function toolHome(tool: SupportedAgentTool, env: NodeJS.ProcessEnv = process.env): string {
  const host = hosts[tool];
  return ("homeEnv" in host && env[host.homeEnv]) || join(homeDir(env), host.home);
}

export function findBinary(binary: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return Bun.which(binary, { PATH: env.PATH ?? "" });
}

export function validateToolName(tool: string): tool is SupportedAgentTool {
  return SUPPORTED_AGENT_TOOLS.includes(tool as SupportedAgentTool);
}

export function toolConfigCandidates(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string[] {
  const { configs, project } = hosts[tool];
  const dirs = [toolHome(tool, env)];
  if (project !== null) dirs.push(join(cwd, project));
  return dirs.flatMap((dir) => configs.map((name) => join(dir, name)));
}

export function existingToolConfigs(
  tool: SupportedAgentTool,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string[] {
  return toolConfigCandidates(tool, env, cwd).filter((candidate) => existsSync(candidate));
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
  const { remote, schema } = hosts[tool];
  return remote ?? `bundled://schemas/${schema}.schema.json`;
}

export function schemaDraft(tool: SupportedAgentTool): string {
  return hosts[tool].draft;
}

export function doctorSummary(tool: SupportedAgentTool, ready: boolean): string {
  const { doctor } = hosts[tool];
  return ready ? doctor.ready : doctor.incomplete;
}

export function toolLabel(tool: SupportedAgentTool): string {
  return hosts[tool].label;
}

function schemaDir(env: NodeJS.ProcessEnv): string {
  return join(homeDir(env), ".config", "agent-smith", "schemas");
}

export function schemaCachePath(tool: SupportedAgentTool, env: NodeJS.ProcessEnv = process.env): string {
  return join(schemaDir(env), `${hosts[tool].schema}.schema.json`);
}

export function modelsDevSchemaCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(schemaDir(env), "models-dev-model.schema.json");
}

export function schemaMetadataPath(tool: SupportedAgentTool, env: NodeJS.ProcessEnv = process.env): string {
  return join(schemaDir(env), `${hosts[tool].schema}.schema.metadata.json`);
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

type BundledTool = {
  [Tool in SupportedAgentTool]: (typeof hosts)[Tool]["remote"] extends null ? Tool : never;
}[SupportedAgentTool];

const bundledSchemas: Partial<Record<SupportedAgentTool, object>> = {
  pi: piSchema,
  grok: grokSchema,
} satisfies Record<BundledTool, object>;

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
  const schema = bundledSchemas[tool];
  if (schema) {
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
