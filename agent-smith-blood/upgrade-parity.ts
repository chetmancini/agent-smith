// Exercise the native updater without touching GitHub or real host settings.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "smith upgrade ")));
const bin = join(home, ".local/bin");
const cli = join(bin, "agent-smith");
const metrics = join(home, "metrics");
const calls = join(home, "calls");
const env = { HOME: home, PATH: bin, METRICS_DIR: metrics };
const text = (path: string) => readFileSync(path, "utf8");
function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function script(path: string, value: string) {
  write(path, `#!/bin/sh\nset -eu\n${value}\n`);
  chmodSync(path, 0o700);
}
function run(args: string[], success = true, extra: Record<string, string> = {}) {
  const result = Bun.spawnSync([cli, ...args], { cwd: home, env: { ...env, ...extra }, timeout: 30000 });
  const output = result.stdout.toString() + result.stderr.toString();
  assert.equal(result.exitCode, success ? 0 : 1, `${args.join(" ")}\n${output}`);
  return output;
}
const install = (...args: string[]) => JSON.parse(run(["install", ...args, "--json"]));
const upgrade = (...args: string[]) => run(["upgrade", ...args]);
const version = "999.1.2";
const target =
  process.platform === "darwin" ? "Darwin-arm64" : process.arch === "arm64" ? "Linux-aarch64" : "Linux-x86_64";
const archive = `agent-smith-${version}-${target}.tar.gz`;
const file = join(home, archive);
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
function release(body: string) {
  script(join(home, "agent-smith"), body);
  const tar = Bun.spawnSync(["tar", "-czf", archive, "agent-smith"], {
    cwd: home,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  assert.equal(tar.exitCode, 0);
  write(`${file}.sha256`, `${digest(file)}  ${archive}\n`);
}

try {
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  copyFileSync(join(import.meta.dir, "agent-smith"), cli);
  chmodSync(cli, 0o700);
  const previous = digest(cli);
  for (const tool of ["uname", "tar", "gzip"]) {
    const path = Bun.which(tool);
    assert(path);
    symlinkSync(path, join(bin, tool));
  }
  script(
    join(bin, "curl"),
    `
    for arg in "$@"; do url=$arg; done
    case "$url" in
      https://api.github.com/repos/chetmancini/agent-smith/releases/latest)
        printf '{"tag_name":"v%s"}' "\${TAG:-999.1.2}" ;;
      https://github.com/chetmancini/agent-smith/releases/download/v999.1.2/*)
        while [ "$1" != -o ]; do shift; done
        [ "$2" = "\${url##*/}" ]
        /bin/cp "$HOME/$2" "$2" ;;
      *) exit 1 ;;
    esac`,
  );
  const { repoRoot: root } = install();
  const old = join(dirname(root), "0.1.0-0000000000000000");
  cpSync(root, old, { recursive: true, verbatimSymlinks: true });
  write(join(old, ".agent-smith-bundle"), "0.1.0");
  const hooks = join(home, ".gemini/config/hooks.json");
  const antigravity = text(join(root, "antigravity/hooks.json")).replaceAll(root, old);
  write(join(old, "antigravity/hooks.json"), antigravity);
  write(hooks, JSON.stringify({ other: 1, "agent-smith": JSON.parse(antigravity) }));
  const pi = join(home, ".pi/agent/settings.json");
  const linked = join(home, "dotfiles/pi.json");
  const settings = (bundle: string) =>
    JSON.stringify({ packages: ["npm:other", relative(dirname(pi), bundle)], other: true });
  write(linked, settings(old));
  mkdirSync(dirname(pi), { recursive: true });
  symlinkSync(linked, pi);
  const adapter = join(home, ".config/opencode/plugins/agent-smith/index.js");
  const source = (
    bundle: string,
  ) => `const entry = join(homedir(), "${relative(home, bundle)}/opencode-plugin/dist/index.js")
const { AgentSmithPlugin } = await import(pathToFileURL(entry).href)
export default {
  id: "agent-smith",
}
`;
  write(adapter, source(old));
  const config = join(home, ".config/opencode/opencode.json");
  const custom = JSON.stringify({ plugin: ["agent-smith-opencode", "/other/plugin"] });
  write(config, custom);
  const codex = join(home, ".codex/plugins/agent-smith");
  mkdirSync(dirname(codex), { recursive: true });
  symlinkSync(old, codex);
  write(
    join(home, ".claude/plugins/known_marketplaces.json"),
    JSON.stringify({ "agent-smith": { source: { source: "directory", path: old } } }),
  );
  write(
    join(home, ".claude/plugins/installed_plugins.json"),
    JSON.stringify({ plugins: { "agent-smith@agent-smith": [{}] } }),
  );
  write(
    join(home, ".gemini/extensions/agent-smith/.gemini-extension-install.json"),
    JSON.stringify({ type: "link", source: join(old, "gemini-extension") }),
  );
  const grok = join(home, ".grok/installed-plugins/registry.json");
  write(
    grok,
    JSON.stringify({
      repos: {
        repo: {
          kind: { type: "Local", source_path: join(old, "grok-plugin") },
          plugins: { "agent-smith": { version: "0.1.0" } },
        },
      },
    }),
  );
  for (const host of ["codex", "grok", "claude", "gemini", "opencode", "pi", "agy"]) {
    script(
      join(bin, host),
      `echo "${host} $*" >> "$HOME/calls"
      if [ "${host}" = codex ] && [ -n "\${EDIT_CONFIG:-}" ]; then
        echo '{"changed":true}' > "$HOME/.config/opencode/opencode.json"
      fi
      if [ "\${FAIL_HOST:-}" = "${host}" ]; then exit 1; fi
      if [ "${host}" = grok ] && [ "$2" = install ]; then
        if [ "\${FAIL_GROK:-}" = both ] || [ "\${FAIL_GROK:-}" = "$3" ]; then exit 1; fi
      fi`,
    );
  }
  assert.match(run(["upgrade"], true, { TAG: "0.0.1" }), /current or newer/);
  assert.match(run(["upgrade"], false, { TAG: "1.2.3/bad" }), /Invalid release/);
  const check = upgrade("--check");
  assert.equal(check.match(/Reconnect /g)?.length, 7, check);
  assert(!existsSync(calls));
  assert.equal(text(pi), settings(old));
  assert.equal(readlinkSync(codex), old);
  assert.equal(digest(cli), previous);
  const codexSettings = join(home, ".codex/config.toml");
  write(codexSettings, "[features]\nhooks = false\n");
  assert(!upgrade("--check").includes("Reconnect Codex"));
  write(codexSettings, '[plugins."agent-smith@local-personal-plugins"]\nenabled = false\n');
  assert(!upgrade("--check").includes("Reconnect Codex"));
  write(codexSettings, "[features]\nhooks = true\n");
  const claudeSettings = join(home, ".claude/settings.json");
  write(claudeSettings, JSON.stringify({ enabledPlugins: { "agent-smith@agent-smith": false } }));
  assert(!upgrade("--check").includes("Reconnect Claude"));
  write(claudeSettings, "{}");
  const single = text(grok);
  const { repo } = JSON.parse(single).repos;
  write(grok, JSON.stringify({ repos: { repo, duplicate: repo } }));
  assert(!upgrade("--check").includes("Reconnect Grok"));
  assert.equal(
    JSON.parse(run(["health", "--json"])).find((r: { tool: string }) => r.tool === "grok").registration,
    "unverified",
  );
  write(grok, single);
  const repaired = upgrade("--repair");
  assert.equal(repaired.match(/reconnected/g)?.length, 7, repaired);
  assert.equal(readlinkSync(pi), linked);
  assert.equal(text(pi), settings(root));
  assert.equal(text(adapter), source(root));
  assert.equal(text(config), custom);
  assert.equal(readlinkSync(codex), root);
  assert.deepEqual(JSON.parse(text(hooks)), {
    other: 1,
    "agent-smith": JSON.parse(text(join(root, "antigravity/hooks.json"))),
  });
  for (const call of [
    "codex plugin add agent-smith@local-personal-plugins",
    "opencode reload",
    `claude plugin marketplace add ${root}`,
    "claude plugin update agent-smith@agent-smith",
    `gemini extensions link ${root}/gemini-extension`,
    "grok plugin uninstall agent-smith --keep-data",
    `grok plugin install ${root}/grok-plugin`,
  ]) {
    assert(text(calls).includes(call), call);
  }
  assert(!existsSync(join(metrics, ".dashboard-ready")));
  const events = join(metrics, "events.jsonl");
  const event = (event_type: string, day: number) =>
    JSON.stringify({
      ts: `2026-01-0${day}T00:00:00.000Z`,
      event_type,
      tool: "codex",
      session_id: "secret-session",
      metadata: { prompt: "secret" },
    });
  write(
    events,
    [event("session_stop", 3), event("tool_attempt", 2), event("tool_attempt", 1), event("analysis_run", 4), ""].join(
      "\n",
    ),
  );
  const report = run(["health", "--json"]);
  assert(!report.includes("secret") && !report.includes(home));
  const rows = JSON.parse(report);
  assert.equal(rows.length, 7);
  assert.deepEqual(
    rows.find((row: { tool: string }) => row.tool === "codex"),
    {
      tool: "codex",
      registration: "review-hooks",
      observed: 1,
      supported: 7,
      lastEvent: "2026-01-03T00:00:00.000Z",
      lastCall: "2026-01-02T00:00:00.000Z",
    },
  );
  assert.equal(rows.find((row: { tool: string }) => row.tool === "pi").lastEvent, null);
  assert.match(run(["health"]), /review \/hooks/);
  // A separate host can update this file between discovery and publication.
  write(adapter, source(old));
  write(config, JSON.stringify({ plugin: [join(old, "opencode-plugin")] }));
  const previousFiles = readdirSync(dirname(adapter)).sort();
  assert.match(run(["upgrade", "--repair"], false, { EDIT_CONFIG: "1" }), /OpenCode could not reconnect/);
  assert.equal(text(adapter), source(old), "failed second edit must restore the first");
  assert.deepEqual(readdirSync(dirname(adapter)).sort(), previousFiles, "rollback must clean up staging and backups");
  assert.deepEqual(JSON.parse(text(config)), { changed: true });
  // The path also occurs outside the plugin array with different JSON escaping.
  const entry = join(old, "opencode-plugin");
  write(config, `{"plugin":["${entry.replaceAll("/", "\\/")}"],"note":"${entry}"}`);
  assert.match(run(["upgrade", "--repair"], false, { FAIL_HOST: "claude" }), /partially complete/);
  assert.equal(text(adapter), source(root));
  assert.deepEqual(JSON.parse(text(config)), { plugin: [join(root, "opencode-plugin")], note: entry });
  assert.match(
    run(["upgrade", "--repair"], false, { FAIL_GROK: join(root, "grok-plugin") }),
    /Restored previous Grok plugin/,
  );
  assert(text(calls).includes(`grok plugin install ${old}/grok-plugin --trust`));
  assert.match(run(["upgrade", "--repair"], false, { FAIL_GROK: "both" }), /install --tool grok/);
  const address = run(["up", "--no-open"]).match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\//)?.[0];
  assert(address);
  const instance = async () => (await fetch(`${address}signals`)).headers.get("X-Smith-Instance");
  const before = await instance();
  assert(before);
  release(`echo "agent-smith ${version} (Blood)"`);
  write(`${file}.sha256`, "bad\n");
  assert.match(run(["upgrade"], false), /checksum mismatch/);
  release('echo "agent-smith 0.0.0 (Blood)"');
  assert.match(run(["upgrade"], false), /does not match/);
  release(`[ "$1" = --version ] || exit 1
    echo "agent-smith ${version} (Blood)"`);
  assert.match(run(["upgrade"], false), /Restored/);
  assert.equal(digest(cli), previous);
  assert.equal(await instance(), before);
  // A listener launched by a supervisor has a server lock, but no control file.
  rmSync(join(metrics, ".dashboard-control.lock"));
  assert.match(upgrade("--repair"), /Dashboard restarted/);
  assert.notEqual(await instance(), before);
  run(["down"]);
  // A complete release exchange, including a new versioned integration tree.
  const next = join(dirname(root), `${version}-1111111111111111`);
  cpSync(root, next, { recursive: true, verbatimSymlinks: true });
  write(join(next, ".agent-smith-bundle"), version);
  release(`case "$1" in
      --version) echo "agent-smith ${version} (Blood)" ;;
      install) printf '{"repoRoot":"%s"}' "$HOME/.local/share/agent-smith/${version}-1111111111111111" ;;
      *) exit 1 ;;
    esac`);
  assert.match(upgrade(), /999.1.2 installed/);
  assert.equal(text(pi), settings(next));
  assert.equal(text(adapter), source(next));
  assert.equal(digest(cli), digest(join(home, "agent-smith")));
  console.log("✓ health, seven managed hosts, offline repair, dashboard restart, release verification and rollback");
} finally {
  if (existsSync(join(metrics, ".dashboard-ready"))) run(["down"]);
  rmSync(home, { recursive: true, force: true });
}
