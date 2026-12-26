import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { bundleOpenCode } from "./bundle-opencode";
import { nativeHookManifest } from "./native-hooks";

// Each manifest exercises up to eleven separate hook processes.
setDefaultTimeout(30_000);

const source = dirname(import.meta.dir);
const cli = process.env.AGENT_SMITH_BLOOD_BIN || join(import.meta.dir, "agent-smith");
let root: string;
let binary: string;
let metrics: string;
let original: NodeJS.ProcessEnv;

beforeEach(() => {
  original = { ...process.env };
  root = realpathSync(mkdtempSync(join(tmpdir(), "smith's host ")));
  binary = join(root, "agent-smith-blood/agent-smith");
  metrics = join(root, "metrics");
  mkdirSync(dirname(binary));
  symlinkSync(cli, binary);
  mkdirSync(join(root, "bin"));
  process.env.HOME = root;
  process.env.METRICS_DIR = metrics;
  process.env.PATH = join(root, "bin");
  process.env.AGENT_METRICS_ENABLED = "1";
  process.env.AUTO_ANALYZE_ENABLED = "0";
  delete process.env.AGENT_SMITH_RUNTIME;
  delete process.env.AGENT_SMITH_BLOOD_BIN;
});

afterEach(() => {
  process.env = original;
  rmSync(root, { recursive: true, force: true });
});

function events() {
  return readFileSync(join(metrics, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

for (const [file, host] of [
  ["hooks/hooks.json", "claude"],
  [".codex/hooks.json", "codex"],
  ["gemini-extension/hooks/hooks.json", "gemini"],
  [".grok/hooks/hooks.json", "grok"],
  ["grok-plugin/hooks/hooks.json", "grok"],
]) {
  test(`${file} invokes native hooks once without Bash or checkout files`, () => {
    const raw = readFileSync(join(source, file), "utf8");
    const escaped = JSON.stringify(`'${binary.replaceAll("'", "'\\''")}'`).slice(1, -1);
    const installed = nativeHookManifest(file, raw).replaceAll("__SMITH_NATIVE_EXECUTABLE__", () => escaped);
    const original = JSON.parse(raw);
    const manifest = JSON.parse(installed);
    for (const name of Object.keys(original.hooks)) {
      for (const [i, group] of original.hooks[name].entries()) {
        for (const [j, registered] of group.hooks.entries()) {
          const current = manifest.hooks[name][i].hooks[j];
          expect(current).toEqual({ ...registered, command: current.command });
          expect(current.command).not.toContain("bash");
          expect(current.command).toContain(` hook ${registered.command.match(/([a-z-]+)\.sh/)[1]} `);
          const stdout = execFileSync("/bin/sh", ["-c", current.command], {
            cwd: root,
            env: { HOME: root, METRICS_DIR: metrics, PATH: process.env.PATH, AUTO_ANALYZE_ENABLED: "0" },
            input: JSON.stringify({ session_id: "fixture", cwd: root, prompt: "fix it", tool_name: "Bash" }),
            encoding: "utf8",
          });
          if (current.command.includes(" hook vague-prompt ")) {
            if (host === "codex" || host === "gemini") {
              expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain("clarifying question");
            } else expect(stdout).toContain("clarifying question");
          }
        }
      }
    }
    const rows = events();
    expect(rows.filter((row) => row.event_type === "session_start")).toHaveLength(1);
    expect(rows.every((row) => row.tool === host && row.session_id === rows[0].session_id)).toBe(true);
    const stop = rows.find((row) => row.event_type === "session_stop");
    expect(stop.metadata.stop_reason).toBe(host === "claude" ? "completed" : "turn_complete");
    if (host === "gemini") {
      expect(rows.filter((row) => row.event_type === "context_compression").map((row) => row.metadata.trigger)).toEqual(
        ["auto", "manual"],
      );
    }
  });
}

test("Pi uses native hooks, selects explicit and unbuilt fallback, and never retries a failed write", async () => {
  const extension = join(root, ".pi/extensions/agent-smith/index.ts");
  mkdirSync(dirname(extension), { recursive: true });
  copyFileSync(join(source, ".pi/extensions/agent-smith/index.ts"), extension);
  const pi = await import(pathToFileURL(extension).href);
  const handlers = new Map();
  pi.default({ on: (name: string, handler: unknown) => handlers.set(name, handler), registerCommand() {} });
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "fixture", getSessionFile: () => "" } };
  handlers.get("session_start")({}, ctx);
  expect(handlers.get("input")({ text: "fix it" }, ctx).text).toContain("clarifying question");
  expect(events().map((row) => [row.tool, row.event_type])).toEqual([
    ["pi", "session_start"],
    ["pi", "clarifying_question"],
  ]);
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "hooks/session-start.sh"), 'printf x >> "$HOME/fallback"\n');
  process.env.PATH = "/bin:/usr/bin";
  process.env.AGENT_SMITH_RUNTIME = "typescript";
  handlers.get("session_start")({}, ctx);
  delete process.env.AGENT_SMITH_RUNTIME;
  rmSync(binary);
  handlers.get("session_start")({}, ctx);
  writeFileSync(binary, "#!/bin/sh\nexit 7\n", { mode: 0o700 });
  handlers.get("session_start")({}, ctx);
  expect(readFileSync(join(root, "fallback"), "utf8")).toBe("xx");
});

test("installed OpenCode skips missing runners and preserves argv even with telemetry disabled", async () => {
  const entry = join(root, "opencode-plugin/dist/index.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, await bundleOpenCode());
  const { default: plugin } = await import(pathToFileURL(entry).href);
  const directory = join(root, "work");
  mkdirSync(directory);
  for (const file of ["widget one.ts", "widget one.test.ts", "vitest.config.ts", "item.py", "test_item.py"]) {
    writeFileSync(join(directory, file), "");
  }
  const calls: string[][] = [];
  const hooks = await plugin({
    directory,
    client: { app: { log: async () => {} } },
    $: {
      nothrow: () => (_: TemplateStringsArray, argv: string[]) => ({
        quiet: async () => {
          calls.push(argv);
          return { exitCode: 1 };
        },
      }),
    },
  });
  await hooks.event({ event: { type: "session.created", properties: { info: { id: "fixture" } } } });
  expect(events()[0].tool).toBe("opencode");
  const edit = (filePath: string) =>
    hooks["tool.execute.after"](
      { tool: "edit", sessionID: "fixture", args: { filePath } },
      { title: "edit", output: "", metadata: { exitCode: 0 } },
    );
  // Three failed commands would trigger test_failure_loop.
  for (let i = 0; i < 3; i++) await edit("item.py");
  await edit("widget one.ts");
  expect(calls).toEqual([]);
  expect(events().some((event) => event.event_type === "test_failure_loop")).toBe(false);
  writeFileSync(join(root, "bin", "pytest"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await edit("item.py");
  expect(calls).toEqual([["pytest", join(directory, "test_item.py"), "-x", "-q", "--tb=short"]]);

  process.env.AGENT_METRICS_ENABLED = "0";
  writeFileSync(join(root, "bin", "npx"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await edit("widget one.ts");
  expect(calls).toEqual([
    ["pytest", join(directory, "test_item.py"), "-x", "-q", "--tb=short"],
    ["npx", "--no-install", "vitest", "run", join(directory, "widget one.test.ts"), "--reporter=verbose"],
  ]);
});
