// Run both host implementations with isolated homes and no real CLIs on PATH.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const cli = join(repo, "agent-smith-app/src/cli.ts");
const executable = process.argv[2] ? resolve(process.argv[2]) : join(import.meta.dir, "agent-smith");
const root = realpathSync(mkdtempSync(join(tmpdir(), "smith-hosts-")));
const bin = join(root, "bin");
const cwd = join(root, "project");

function write(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function stub(name: string, script: string) {
  const path = join(bin, name);
  write(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o700);
}

function checkCodexRollback() {
  for (const existing of [false, true]) {
    const home = join(root, existing ? "existing" : "new");
    const config = join(home, ".codex/config.toml");
    const marketplace = join(home, ".agents/plugins/marketplace.json");
    const plugins = join(home, ".codex/plugins");
    const original = 'model = "keep"\n# preserve my comments\n';
    const market = '{"plugins":[{"name":"keep"}]}\n';
    if (existing) {
      write(config, original);
      write(marketplace, market);
    }
    // A file in place of the plugin directory fails the last publish step.
    write(plugins, "keep");
    const run = () =>
      Bun.spawnSync([executable, "install-codex", "--repo-root", repo, "--json"], {
        cwd,
        env: { HOME: home, PATH: bin },
      });
    assert.equal(run().exitCode, 1);
    assert.equal(readFileSync(plugins, "utf8"), "keep");
    for (const [path, text] of [
      [config, original],
      [marketplace, market],
    ]) {
      assert.equal(existsSync(path), existing);
      if (existing) assert.equal(readFileSync(path, "utf8"), text);
      assert.ok(!readdirSync(dirname(path)).some((file) => file.includes(".install-")));
    }
    rmSync(plugins);
    write(join(plugins, "agent-smith/sentinel"), "old checkout");
    const result = run();
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(readlinkSync(join(plugins, "agent-smith")), repo);
    const backup = readdirSync(plugins).find((file) => file.startsWith("agent-smith.backup-"));
    assert.ok(backup);
    assert.equal(readFileSync(join(plugins, backup, "sentinel"), "utf8"), "old checkout");
  }
}

function exercise(system: "blood" | "typescript") {
  // Keep both homes on the same side of "project" in sorted path lists.
  const home = join(root, `home-${system}`);
  const cache = join(home, ".config/agent-smith/schemas");
  const prefix = system === "blood" ? [executable] : [process.execPath, cli];
  const outputs: unknown[] = [];
  const env = {
    HOME: home,
    METRICS_DIR: join(home, "metrics"),
    PATH: bin,
    AGENT_SMITH_REPO_ROOT: repo,
    GEMINI_CLI_HOME: join(home, "gemini-custom"),
    NO_COLOR: "1",
  };
  function run(args: string[], status = 0) {
    const result = Bun.spawnSync([...prefix, ...args], { cwd, env });
    assert.equal(result.exitCode, status, `${system} ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout
      .toString()
      .replaceAll(home, "<home>")
      .replace(/^Fetched: .*$/m, "Fetched: <time>");
  }
  function compareJson(args: string[], status = 0) {
    const data = JSON.parse(run(args, status), (key, value) => (key === "fetched_at" ? "<time>" : value));
    outputs.push(data);
    return data;
  }
  mkdirSync(home);
  mkdirSync(bin);
  assert.equal(compareJson(["doctor", "--json"]).overallStatus, "skip");
  for (const tool of ["claude", "gemini", "codex", "opencode", "pi", "agy"]) stub(tool, "exit 9");
  stub(
    "grok",
    'test "$1 $2 $3 $4" = "plugin install $AGENT_SMITH_REPO_ROOT/grok-plugin --trust" || exit 1\necho Installed',
  );
  assert.equal(compareJson(["doctor", "--json"], 1).overallStatus, "fail");

  write(
    join(home, ".claude/plugins/known_marketplaces.json"),
    '{"agent-smith":{"source":{"repo":"chetmancini/agent-smith"}}}',
  );
  write(join(home, ".claude/plugins/installed_plugins.json"), '{"plugins":{"agent-smith@agent-smith":[{}]}}');
  write(join(home, ".claude/settings.json"), '{"enabledPlugins":{"agent-smith@agent-smith":true}}');
  write(
    join(env.GEMINI_CLI_HOME, "extensions/agent-smith/.gemini-extension-install.json"),
    JSON.stringify({ type: "link", source: join(repo, "gemini-extension") }),
  );
  write(join(home, ".config/opencode/opencode.json"), '{"plugin":["agent-smith-opencode"]}');
  const installed = Bun.spawnSync([executable, "install-antigravity", "--repo-root", repo, "--json"], { env, cwd });
  assert.equal(installed.exitCode, 0, installed.stderr.toString());
  const pi = join(home, ".pi/agent/settings.json");
  write(pi, '{"theme":"dark","packages":["other",{"source":"unchanged"}]}');
  const codex = join(home, ".codex/config.toml");
  write(codex, 'model = "sample"\n[features]\nhooks = false\n');
  for (const command of ["install-codex", "install-pi", "install-grok"]) {
    compareJson([command, "--repo-root", repo, "--json"]);
    if (command !== "install-grok") {
      const repeat = compareJson([command, "--repo-root", repo, "--json"]);
      assert(Object.values(repeat.changed).every((v) => v === false));
    }
  }
  assert.equal(readlinkSync(join(home, ".codex/plugins/agent-smith")), repo);
  outputs.push(JSON.parse(readFileSync(join(home, ".agents/plugins/marketplace.json"), "utf8")));
  outputs.push(JSON.parse(readFileSync(pi, "utf8")));
  outputs.push(Bun.TOML.parse(readFileSync(codex, "utf8")));
  assert.equal(compareJson(["doctor", "--json"]).overallStatus, "pass");
  outputs.push(run(["doctor"]));

  for (const tool of ["pi", "grok"]) compareJson(["refresh-schemas", "--tool", tool, "--json"]);
  const schema = {
    type: "object",
    properties: {
      model: { type: "string", description: "Model" },
      features: { type: "object", deprecated: true },
      sandbox_mode: { type: "string", default: "read-only" },
    },
  };
  write(join(cache, "codex-config.schema.json"), JSON.stringify(schema));
  write(join(cache, "antigravity-cli-settings.schema.json"), JSON.stringify(schema));
  write(join(home, ".gemini/antigravity-cli/settings.json"), '{"model":"sample"}');
  write(join(cache, "gemini-cli-settings.schema.json"), JSON.stringify(schema));
  write(join(env.GEMINI_CLI_HOME, "settings.json"), '{"model":"sample"}');
  // Group an unset key shared by two scopes and an issue specific to one.
  write(join(cwd, ".gemini/settings.json"), '{"model":"project","experimental":true}');
  write(join(home, ".grok/config.toml"), 'custom = "allowed"\n');
  for (const tool of ["codex", "gemini", "grok", "pi", "antigravity"]) {
    compareJson(["validate-agent-config", "--tool", tool, "--json"]);
    outputs.push(run(["validate-schemas", "--tool", tool]));
    compareJson(["update-settings", "--tool", tool, "--no-refresh", "--format", "json"]);
    outputs.push(run(["upgrade-settings", "--tool", tool, "--no-refresh"]));
  }
  stub("ajv", 'test "$1" = "validate" && test -f "$5" && test "$6" = "--spec=draft2020" || exit 1');
  for (const tool of ["codex", "gemini", "antigravity"]) {
    const data = compareJson(["validate-schemas", "--tool", tool, "--json"]);
    assert.equal(data.configs[0].schemaCheckStatus, "valid");
  }
  rmSync(bin, { recursive: true, force: true });
  return outputs;
}

try {
  mkdirSync(cwd);
  checkCodexRollback();
  const typescript = exercise("typescript");
  const blood = exercise("blood");
  for (const [i, expected] of typescript.entries()) assert.deepEqual(blood[i], expected, `host check ${i + 1}`);
  assert.equal(blood.length, typescript.length);
  console.log(
    `✓ ${blood.length} host comparisons passed with isolated tools, installs, config validation and settings plans`,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
