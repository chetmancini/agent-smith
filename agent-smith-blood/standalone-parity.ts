// Test the shipped host tree with no checkout in the CLI's search paths.
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const source = resolve(process.argv[2] ?? join(import.meta.dir, "agent-smith"));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "smith-standalone-")));
const home = join(temp, "user's $HOME with spaces");
const cwd = join(temp, "untrusted project");
const bin = join(temp, "bin");
const cli = join(bin, "agent-smith");
const env = { HOME: home, PATH: bin, METRICS_DIR: join(home, "metrics") };

function write(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function run(...args: string[]) {
  const result = Bun.spawnSync([cli, ...args, "--json"], { env, cwd });
  assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr.toString()}`);
  return JSON.parse(result.stdout.toString());
}

try {
  mkdirSync(home);
  mkdirSync(bin);
  copyFileSync(source, cli);
  chmodSync(cli, 0o700);
  write(join(cwd, "agent-smith-app/package.json"), "{}");
  write(join(cwd, "schemas/pi-settings.schema.json"), "bad schema");
  write(join(cwd, ".codex-plugin/plugin.json"), "bad manifest");
  const base = join(home, ".local/share/agent-smith");
  for (const tool of ["pi", "grok"]) {
    const { schemaPath } = run("refresh-schemas", "--tool", tool);
    const expected = join(import.meta.dir, "../schemas", schemaPath.split("/").at(-1));
    assert.deepEqual(JSON.parse(readFileSync(schemaPath, "utf8")), JSON.parse(readFileSync(expected, "utf8")));
  }
  assert.equal(existsSync(base), false);

  const { repoRoot: root } = run("install");
  assert.equal(dirname(root), base);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  const link = join(root, "agent-smith-blood/agent-smith");
  assert.equal(readlinkSync(link), cli);
  const extension = join(root, ".pi/extensions/agent-smith/index.ts");
  const pi = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).pi;
  assert.deepEqual(
    pi.extensions.map((path: string) => resolve(root, path)),
    [extension],
  );
  const first = statSync(extension).ino;
  assert.equal(run("install").repoRoot, root);
  assert.equal(statSync(extension).ino, first);
  assert.equal(existsSync(join(home, ".codex/config.toml")), false);
  assert.equal(existsSync(join(home, ".pi/agent/settings.json")), false);

  const registry = join(home, ".gemini/config/hooks.json");
  assert.equal(existsSync(registry), false);
  const other = { PreInvocation: [{ type: "command", command: "preserve-me" }] };
  write(registry, JSON.stringify({ other, "agent-smith": { Stop: [] } }));
  for (const tool of ["codex", "pi", "grok", "claude", "gemini", "opencode", "agy"]) {
    const script = tool === "grok" ? 'printf "%s\\n" "$@" > "$HOME/grok.args"' : "exit 99";
    const stub = join(bin, tool);
    write(stub, `#!/bin/sh\n${script}\n`);
    chmodSync(stub, 0o700);
  }
  for (const tool of ["codex", "pi", "grok", "antigravity"]) {
    assert.equal(run(`install-${tool}`).paths.repoRoot, root);
    if (tool !== "grok") {
      const { changed } = run("install", "--tool", tool);
      assert.ok(Object.values(changed).every((value) => value === false));
    }
  }
  assert.deepEqual(readFileSync(join(home, "grok.args"), "utf8").trim().split("\n"), [
    "plugin",
    "install",
    join(root, "grok-plugin"),
    "--trust",
  ]);
  assert.equal(readlinkSync(join(home, ".codex/plugins/agent-smith")), root);

  const claude = join(home, ".claude");
  write(
    join(claude, "plugins/known_marketplaces.json"),
    JSON.stringify({
      "agent-smith": { source: { source: "directory", path: root } },
    }),
  );
  write(join(claude, "plugins/installed_plugins.json"), '{"plugins":{"agent-smith@agent-smith":[{}]}}');
  write(join(claude, "settings.json"), '{"enabledPlugins":{"agent-smith@agent-smith":true}}');
  write(
    join(home, ".gemini/extensions/agent-smith/.gemini-extension-install.json"),
    JSON.stringify({ type: "link", source: join(root, "gemini-extension") }),
  );
  write(join(home, ".config/opencode/opencode.json"), JSON.stringify({ plugin: [join(root, "opencode-plugin")] }));
  assert.equal(run("doctor").overallStatus, "pass");
  assert.equal(run("doctor", "--repo-root", root).overallStatus, "pass");
  const adapter = join(home, ".config/opencode/plugins/agent-smith/index.js");
  write(join(home, ".config/opencode/opencode.json"), '{"plugins":[]}');
  write(
    adapter,
    `const entry = join(homedir(), "${root.slice(home.length + 1)}/opencode-plugin/dist/index.js")
    export default {
      id: "agent-smith",
      async setup(ctx) {
        const { AgentSmithPlugin } = await import(pathToFileURL(entry).href)
        return AgentSmithPlugin(ctx)
      }
    }`,
  );
  assert.equal(run("doctor").overallStatus, "pass");

  for (const path of [
    "hooks/hooks.json",
    ".codex/hooks.json",
    "gemini-extension/hooks/hooks.json",
    ".grok/hooks/hooks.json",
    "grok-plugin/hooks/hooks.json",
  ]) {
    const manifest = readFileSync(join(root, path), "utf8");
    assert.doesNotMatch(manifest, /__SMITH_NATIVE_|\/hooks\/[\w-]+\.sh/);
    const command = JSON.parse(manifest).hooks.SessionStart[0].hooks[0].command;
    const result = Bun.spawnSync(["/bin/sh", "-c", command], {
      env,
      cwd,
      stdin: Buffer.from(JSON.stringify({ session_id: path, cwd })),
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  }
  const events = readFileSync(join(env.METRICS_DIR, "events.jsonl"), "utf8").trim().split("\n");
  const hosts = events
    .map((line) => JSON.parse(line))
    .filter((event) => event.event_type === "session_start")
    .map((event) => event.tool);
  assert.deepEqual(hosts, ["claude", "codex", "gemini", "grok", "grok"]);
  for (const path of [
    "skills/analyze-config/SKILL.md",
    "commands/analyze-fast.md",
    "grok-plugin/skills/upgrade-settings/SKILL.md",
  ]) {
    assert.doesNotMatch(readFileSync(join(root, path), "utf8"), /scripts\/|__SMITH_NATIVE_/);
  }

  const config = JSON.parse(readFileSync(registry, "utf8"));
  assert.deepEqual(config.other, other);
  const hooks = config["agent-smith"];
  assert.deepEqual(hooks.PreToolUse[0].matcher, ".*");
  const metrics = join(home, "antigravity metrics");
  const call = { name: "run_command", id: "call", args: { CommandLine: "private-command" } };
  function fire(event: string, extra = {}, enabled = "1") {
    const handler = hooks[event][0];
    const command = handler.hooks?.[0].command ?? handler.command;
    const payload = {
      conversationId: "conversation",
      workspacePaths: [cwd],
      lastUserInput: "private-prompt",
      transcriptPath: "private-transcript",
      toolCall: call,
      ...extra,
    };
    const result = Bun.spawnSync(["/bin/sh", "-c", command], {
      env: { ...env, METRICS_DIR: metrics, AGENT_METRICS_ENABLED: enabled },
      cwd,
      stdin: Buffer.from(JSON.stringify(payload)),
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.deepEqual(JSON.parse(result.stdout.toString()), {});
  }
  fire("SessionStart", {}, "0");
  fire("SessionStart", { conversationId: "" });
  assert.equal(existsSync(metrics), false);
  fire("SessionStart");
  fire("PreToolUse");
  fire("PostToolUse", { result: "Command exited with code 0.\nCommand exited with code 42." });
  fire("PostToolUse", { result: "Command exited with code 7.\nprivate-output" });
  fire("PreToolUse", { toolCall: { name: "read_file" } });
  fire("PostToolUse", { toolCall: { name: "edit_file" }, error: "private-error" });
  fire("Stop", { terminationReason: "NO_TOOL_CALL" });
  assert.equal(existsSync(join(metrics, ".transcript_paths")), false);
  const raw = readFileSync(join(metrics, "events.jsonl"), "utf8");
  assert.doesNotMatch(raw, /private-/);
  const rows = raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((r) => r.event_type),
    ["session_start", "tool_attempt", "tool_failure", "tool_failure", "session_stop"],
  );
  assert.ok(rows.every((r) => r.tool === "antigravity" && r.session_id === rows[0].session_id));
  assert.equal(rows[0].metadata.cwd, cwd);
  assert.equal(rows[1].metadata.tool_name, "Bash");
  assert.equal(rows[2].metadata.exit_code, 7);
  assert.equal(rows[2].metadata.tool_use_id, "call");
  assert.equal(rows[3].metadata.tool_name, "Edit");
  assert.equal(rows[4].metadata.stop_reason, "NO_TOOL_CALL");

  // Discover the executable by its CLI name and keep the reporting host distinct.
  write(join(home, ".config/agent-smith/schemas/antigravity-cli-settings.schema.json"), '{"properties":{}}');
  write(
    join(bin, "agy"),
    `#!/bin/sh
[ "$1 $2 $3 $4" = "--mode plan --disable-slash-commands -p" ] || exit 91
[ "$AGENT_SMITH_TOOL" = antigravity ] && [ "$AGENT_METRICS_ENABLED" = 0 ] || exit 92
echo '{"summary":"agy analysis","recommendations":[]}'
`,
  );
  const analysisRun = Bun.spawnSync([cli, "improve", "--tool", "all", "--format", "json"], {
    env: { ...env, METRICS_DIR: metrics },
    cwd,
  });
  assert.equal(analysisRun.exitCode, 0, analysisRun.stderr.toString());
  const { reports: allReports } = JSON.parse(analysisRun.stdout.toString());
  assert.equal(allReports.find((r: { tool: string }) => r.tool === "antigravity").summary, "agy analysis");

  const original = readFileSync(registry, "utf8");
  write(registry, JSON.stringify({ other, "agent-smith": { ...hooks, Stop: [] } }));
  const stale = Bun.spawnSync([cli, "doctor", "--json"], { env, cwd });
  assert.equal(stale.exitCode, 1);
  assert.equal(
    JSON.parse(stale.stdout.toString()).hosts.find((h: { host: string }) => h.host === "antigravity").status,
    "fail",
  );
  assert.equal(run("install-antigravity").changed.hooks, true);
  assert.equal(readFileSync(registry, "utf8"), original);
  for (const malformed of ["{", "[]"]) {
    write(registry, malformed);
    assert.equal(Bun.spawnSync([cli, "install-antigravity"], { env, cwd }).exitCode, 1);
    assert.equal(readFileSync(registry, "utf8"), malformed);
  }
  rmSync(registry);
  symlinkSync(join(home, ".claude/settings.json"), registry);
  assert.equal(Bun.spawnSync([cli, "install-antigravity"], { env, cwd }).exitCode, 1);
  rmSync(registry);
  write(registry, original);

  // No bash, nohup, checkout, or real agent is available to the standalone CLI.
  write(join(temp, "scripts/run-agent-skill.sh"), "exit 99\n");
  const agent = join(bin, "mock-agent");
  const captured = join(home, "agent.args");
  write(
    agent,
    `#!/bin/sh
[ "$AGENT_METRICS_ENABLED" = 0 ] && [ "$AUTO_ANALYZE_ENABLED" = 0 ] || exit 1
printf '%s\\n' "$@" > "$HOME/agent.args"
printf 'mock analysis\\n'
`,
  );
  chmodSync(agent, 0o700);
  const analysis = {
    ...env,
    AGENT_CLI: agent,
    AGENT_SMITH_TOOL: "codex",
    AUTO_ANALYZE_ENABLED: "1",
    AUTO_ANALYZE_MODE: "llm",
    ANALYZE_THRESHOLD: "1",
  };
  const reports = join(env.METRICS_DIR, "reports");
  const generated = () =>
    readdirSync(reports).filter((name) => name.endsWith(".md") && statSync(join(reports, name)).size > 0);
  for (const args of [
    ["rollup", "--drain"],
    ["analyze-config", "--llm"],
    ["hook", "analyze-trigger"],
  ]) {
    const result = Bun.spawnSync([cli, ...args], { cwd, env: analysis });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    if (args[0] === "analyze-config") {
      const request = readFileSync(captured, "utf8");
      assert.deepEqual(request.split("\n").slice(0, 6), [
        "exec",
        "-C",
        root,
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
      ]);
      assert.match(request, /Settings snapshot omitted/);
      assert.doesNotMatch(request, /automated analysis run/);
      rmSync(captured);
    }
  }
  for (let i = 0; i < 200 && generated().length < 2; i++) await Bun.sleep(50);
  assert.equal(generated().length, 2);
  assert.match(readFileSync(captured, "utf8"), /automated analysis run/);
  for (const report of generated()) {
    const path = join(reports, report);
    assert.equal(readFileSync(path, "utf8"), "mock analysis\n");
    assert.equal(statSync(path).mode & 0o077, 0);
  }

  // A subsequent invocation must not follow a substituted directory.
  const redirected = join(root, "skills");
  rmSync(redirected, { recursive: true });
  symlinkSync(cwd, redirected);
  const failure = Bun.spawnSync([cli, "install"], { env, cwd });
  assert.notEqual(failure.exitCode, 0);
  assert.equal(existsSync(join(cwd, "analyze-config/SKILL.md")), false);
  console.log("✓ Standalone setup, seven hosts, direct hooks, mock agent analysis and symlink refusal passed");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
