import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";
import { modelsDevSchemaCachePath, schemaCachePath, SUPPORTED_AGENT_TOOLS, toolBinary } from "../src/lib/agent-hosts";
import { createEvent } from "../src/lib/events";
import type { ImprovementLoopReport } from "../src/lib/loop";
import { resolvePaths } from "../src/lib/paths";
import { appendEvent } from "../src/lib/store";

describe("improvement commands", () => {
  let root: string;
  let repo: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "smith-hosts-"));
    repo = join(root, "target repo");
    env = { HOME: root, PATH: join(root, "bin"), METRICS_DIR: join(root, "metrics") };
    for (const dir of [repo, join(root, "bin"), join(root, ".config/agent-smith/schemas")])
      mkdirSync(dir, { recursive: true });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function run(args: string[]) {
    let stdout = "";
    const status = await runCli(
      [...args, "--repo-root", repo, "--format", "json"],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          throw new Error(text);
        },
        readStdin: async () => "",
      },
      { improve: { env }, loop: { env } },
    );
    return { status, data: JSON.parse(stdout) };
  }

  test("runs analysis, apply and evaluation using each host's own executable and scoped evidence", async () => {
    for (const tool of SUPPORTED_AGENT_TOOLS) {
      if (tool !== "pi" && tool !== "grok") writeFileSync(schemaCachePath(tool, env), '{"properties":{}}');
      writeFileSync(
        join(root, "bin", toolBinary(tool)),
        `#!/bin/bash
set -eu
[[ "$AGENT_METRICS_ENABLED" == 0 && "$AUTO_ANALYZE_ENABLED" == 0 && "$AGENT_SMITH_TOOL" == "${tool}" ]]
prompt="\${!#}"
if [[ "$AGENT_SMITH_TOOL" == antigravity ]]; then
  mode=plan
  if [[ "$prompt" == *"applying one"* ]]; then mode=accept-edits; fi
  [[ "$1 $2 $3 $4" == "--mode $mode --disable-slash-commands -p" ]]
fi
echo '{"progress":"running"}'
case "$prompt" in
  *"reasoning engine"*)
    [[ "$prompt" == *"failure-${tool}"* && "$prompt" != *"obsolete"* ]]
    echo '{"summary":"analysis","recommendations":[{"id":"wording","priority":"medium","category":"prompt","title":"Wording","rationale":"clarify","evidence":["failure"],"actions":[{"type":"prompt_change","description":"clarify","targetFiles":["AGENTS.md"],"safeToAutoApply":true}]}]}'
    ;;
  *"applying one"*)
    echo "${tool}" >> AGENTS.md
    echo '{"summary":"applied","changedFiles":[],"validation":[{"command":"read","outcome":"passed"}],"followUps":[]}'
    ;;
  *"evaluating whether"*)
    [[ -s AGENTS.md ]]
    echo '{"summary":"checked","outcome":"resolved","rationale":"observed","continueLoop":false}'
    ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      for (const sessionId of ["old", "recent"]) {
        appendEvent(
          resolvePaths(env),
          createEvent({ tool, sessionId, eventType: "session_start", metadata: { cwd: repo } }),
        );
        appendEvent(
          resolvePaths(env),
          createEvent({
            tool,
            sessionId,
            eventType: "command_failure",
            metadata: { command: sessionId === "old" ? "obsolete" : `failure-${tool}` },
          }),
        );
      }
    }
    writeFileSync(modelsDevSchemaCachePath(env), "{}");
    const { status, data } = await run(["loop", "--tool", "all", "--sessions", "1", "--project", "target repo"]);
    expect(data.errors).toEqual([]);
    expect(status).toBe(0);
    expect(data.skipped).toEqual([]);
    expect(data.reports.map((report: ImprovementLoopReport) => report.tool)).toEqual([...SUPPORTED_AGENT_TOOLS]);
    for (const report of data.reports as ImprovementLoopReport[]) {
      expect(report.stopReason).toBe("completed");
      expect(report.iterations[0]?.apply.changedFiles).toEqual(["AGENTS.md"]);
    }
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8").trim().split("\n")).toEqual([...SUPPORTED_AGENT_TOOLS]);
  });

  test("isolates a failed host and skips missing binaries and empty histories without schema requests", async () => {
    writeFileSync(join(root, "bin", "pi"), "#!/bin/sh\necho unavailable >&2\nexit 1\n", { mode: 0o700 });
    writeFileSync(join(root, "bin", "claude"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    appendEvent(resolvePaths(env), createEvent({ tool: "pi", sessionId: "pi", eventType: "session_start" }));
    const { status, data } = await run(["improve", "--tool", "all"]);
    expect(status).toBe(1);
    expect(data.skipped).toContain("gemini");
    expect(data.errors).toEqual([{ tool: "pi", message: "reasoning engine failed for pi: unavailable" }]);
    expect(data.reports[0].evidence.totalSessions).toBe(0);
    const empty = await run(["loop", "--tool", "codex"]);
    expect(empty.data.stopReason).toBe("no_sessions");
  });

  test.each([true, false])("stops all further edits after failed validation (target changed: %s)", async (changed) => {
    writeFileSync(join(repo, "README.md"), "original\n");
    for (const tool of ["pi", "grok"] as const) {
      appendEvent(resolvePaths(env), createEvent({ tool, sessionId: tool, eventType: "session_start" }));
      writeFileSync(
        join(root, "bin", tool),
        `#!/bin/bash
case "\${!#}" in
  *"reasoning engine"*) echo '{"summary":"analysis","recommendations":[{"id":"edit","priority":"high","category":"workflow","title":"Edit","rationale":"clarify","evidence":[],"actions":[{"type":"workflow_change","description":"edit","targetFiles":["README.md"],"safeToAutoApply":true}]}]}' ;;
  *"applying one"*) ${changed ? `echo "${tool}" >> README.md` : ":"}
    echo '{"summary":"applied","validation":[{"command":"check","outcome":"failed"}]}' ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
    }
    const { status, data } = await run(["loop", "--tool", "all"]);
    expect(status).toBe(1);
    expect(data.reports).toHaveLength(1);
    expect(data.reports[0].stopReason).toBe("blocked");
    expect(data.skipped).toContain("grok");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe(changed ? "original\npi\n" : "original\n");
    const db = new Database(resolvePaths(env).dbFile, { readonly: true });
    try {
      expect(db.query("SELECT tool, state, changed_files_json FROM recommendation_attempts").all()).toEqual([
        { tool: "pi", state: "blocked", changed_files_json: JSON.stringify(changed ? ["README.md"] : []) },
      ]);
    } finally {
      db.close();
    }
  });

  test("rejects invalid session windows and iterations", async () => {
    for (const flag of ["--limit", "--sessions", "--iterations"]) {
      for (const value of ["0", "-1", "3oops"]) await expect(run(["loop", flag, value])).rejects.toThrow(flag);
    }
  });

  test.each(["apply", "evaluation"])("records interrupted %s and prevents automatic retries", async (stage) => {
    for (const tool of ["pi", "grok"] as const) {
      appendEvent(resolvePaths(env), createEvent({ tool, sessionId: tool, eventType: "session_start" }));
      writeFileSync(
        join(root, "bin", tool),
        `#!/bin/bash
case "\${!#}" in
  *"reasoning engine"*) echo '{"summary":"analysis","recommendations":[{"id":"edit","priority":"high","category":"workflow","title":"Edit","rationale":"clarify","evidence":[],"actions":[{"type":"workflow_change","description":"edit","targetFiles":["README.md","AGENTS.md"],"safeToAutoApply":true}]}]}' ;;
  *"applying one"*) echo "${tool}" >> README.md
    ${stage === "apply" ? 'echo "private diagnostics" >&2; exit 3' : `echo '{"summary":"private diagnostics"}'`} ;;
  *"evaluating whether"*) echo "invalid JSON" ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
    }
    const { status, data } = await run(["loop", "--tool", "all"]);
    expect(status).toBe(1);
    expect(data.errors).toEqual([
      {
        tool: "pi",
        message:
          stage === "apply"
            ? "apply step failed for pi: private diagnostics"
            : "agent output did not include a valid JSON object",
      },
    ]);
    expect(data.skipped).toContain("grok");
    const retry = await run(["loop", "--tool", "pi"]);
    expect(retry.data.stopReason).toBe("no_auto_applicable_recommendations");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("pi\n");
    const db = new Database(resolvePaths(env).dbFile, { readonly: true });
    try {
      const attempts = db.query("SELECT * FROM recommendation_attempts").all();
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({ tool: "pi", state: "blocked", changed_files_json: '["README.md"]' });
      expect(JSON.stringify(attempts)).not.toContain("private diagnostics");
      expect(db.query("SELECT total_attempts, blocked_count, last_summary FROM recommendation_history").get()).toEqual({
        total_attempts: 1,
        blocked_count: 1,
        last_summary: expect.stringContaining(stage),
      });
    } finally {
      db.close();
    }
  });
});
