import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/cli";
import type { AgentRunner } from "../src/lib/agent-runner";
import { createEvent } from "../src/lib/events";
import type { ImprovementLoopReport } from "../src/lib/loop";
import { claimReview } from "../src/lib/review-queue";
import { resolvePaths } from "../src/lib/paths";
import {
  loadRecommendationHistory,
  recommendationFingerprint,
  recordRecommendationOutcome,
  syncSeenRecommendations,
} from "../src/lib/recommendation-history";
import type { ImprovementRecommendation } from "../src/lib/recommendations";
import { appendEvent } from "../src/lib/store";

function createIo() {
  let stdout = "";
  let stderr = "";

  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      readStdin: async () => "",
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function seedSession(sessionId: string): void {
  const paths = resolvePaths(process.env);
  appendEvent(
    paths,
    createEvent({
      eventType: "session_start",
      tool: "codex",
      sessionId,
      metadata: { cwd: "/tmp/agent-smith" },
    }),
  );
  appendEvent(
    paths,
    createEvent({
      eventType: "permission_denied",
      tool: "codex",
      sessionId,
      metadata: { cwd: "/tmp/agent-smith", command: "rm -rf build" },
    }),
  );
  appendEvent(
    paths,
    createEvent({
      eventType: "session_stop",
      tool: "codex",
      sessionId,
      metadata: {
        cwd: "/tmp/agent-smith",
        stop_reason: "end_turn",
        duration_seconds: 9,
      },
    }),
  );
}

function runGit(repoRoot: string, args: string[]): void {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  ) as NodeJS.ProcessEnv;
  const proc = Bun.spawnSync(["git", "-C", repoRoot, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString() || proc.stdout.toString());
  }
}

function readHistoryRow() {
  const paths = resolvePaths(process.env);
  const db = new Database(paths.dbFile, { readonly: true });
  try {
    return db
      .query(
        `
          SELECT recommendation_id, total_attempts, resolved_count, blocked_count, stalled_count, regression_count, last_state, last_summary
          FROM recommendation_history
          LIMIT 1
        `,
      )
      .get() as {
      recommendation_id: string;
      total_attempts: number;
      resolved_count: number;
      blocked_count: number;
      stalled_count: number;
      regression_count: number;
      last_state: string;
      last_summary: string | null;
    } | null;
  } finally {
    db.close();
  }
}

async function runLoopCli(repoRoot: string, runAgent: AgentRunner, iterations = 3): Promise<ImprovementLoopReport> {
  const { io, getStdout } = createIo();
  const exitCode = await runCli(
    ["loop", "--tool", "codex", "--iterations", String(iterations), "--format", "json"],
    io,
    {
      loop: {
        env: process.env,
        repoRoot,
        runAgent,
      },
    },
  );

  const report = JSON.parse(getStdout()) as ImprovementLoopReport;
  expect(exitCode).toBe(report.stopReason === "blocked" ? 1 : 0);
  return report;
}

function makeRecommendation(repoRoot: string, id: string, targetFile: string): ImprovementRecommendation {
  return {
    id,
    title: `Recommendation ${id}`,
    priority: "medium",
    category: "workflow",
    rationale: `Rationale for ${id}`,
    evidence: [`Evidence for ${id}`],
    actions: [
      {
        type: "workflow_change",
        description: `Update ${targetFile}`,
        targetFiles: [join(repoRoot, targetFile)],
        safeToAutoApply: true,
      },
    ],
  };
}

describe("loop", () => {
  let sandbox: string;
  let metricsDir: string;
  let home: string;
  let repoRoot: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "agent-smith-loop-"));
    metricsDir = join(sandbox, "metrics");
    home = join(sandbox, "home");
    repoRoot = join(sandbox, "repo");
    mkdirSync(metricsDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });

    process.env.METRICS_DIR = metricsDir;
    process.env.HOME = home;
    process.env.AGENT_SMITH_TOOL = "codex";

    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n');

    const schemaDir = join(home, ".config", "agent-smith", "schemas");
    mkdirSync(schemaDir, { recursive: true });
    writeFileSync(
      join(schemaDir, "codex-config.schema.json"),
      JSON.stringify({
        type: "object",
        properties: {
          model: { type: "string" },
          permissions: { type: "object" },
        },
      }),
    );
    writeFileSync(
      join(schemaDir, "codex-config.schema.metadata.json"),
      JSON.stringify({
        tool: "codex",
        schema_url: "https://developers.openai.com/codex/config-schema.json",
        schema_path: join(schemaDir, "codex-config.schema.json"),
        fetched_at: "2026-04-20T00:00:00.000Z",
      }),
    );

    writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n");
    writeFileSync(join(repoRoot, "README.md"), "# Agent Smith\n");

    runGit(repoRoot, ["init"]);
    runGit(repoRoot, ["config", "user.email", "agent-smith@example.com"]);
    runGit(repoRoot, ["config", "user.name", "Agent Smith"]);
    runGit(repoRoot, ["add", "AGENTS.md", "README.md"]);
    runGit(repoRoot, ["commit", "-m", "initial"]);

    seedSession("loop-1");
    seedSession("loop-2");
  });

  afterEach(() => {
    delete process.env.METRICS_DIR;
    delete process.env.HOME;
    delete process.env.AGENT_SMITH_TOOL;
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("rolls back the attempt and history together when the counter update fails", () => {
    const paths = resolvePaths();
    const input = {
      paths,
      repoRoot,
      tool: "codex",
      runId: "first",
      iterationIndex: 1,
      recommendation: makeRecommendation(repoRoot, "atomic", "README.md"),
      applySummary: "updated",
    };
    recordRecommendationOutcome({ ...input, state: "resolved" });
    const db = new Database(paths.dbFile);
    try {
      db.exec(`CREATE TRIGGER fail_counter BEFORE UPDATE OF total_attempts ON recommendation_history
        BEGIN SELECT RAISE(ABORT, 'counter update failed'); END`);
      const attempt = () => recordRecommendationOutcome({ ...input, runId: "second", state: "blocked" });
      expect(attempt).toThrow("counter update failed");
      const attempts = db.query("SELECT state FROM recommendation_attempts ORDER BY id");
      expect(attempts.all()).toEqual([{ state: "resolved" }]);
      expect(readHistoryRow()).toMatchObject({ total_attempts: 1, last_state: "resolved", regression_count: 0 });
      db.exec("DROP TRIGGER fail_counter");
      attempt();
      expect(attempts.all()).toEqual([{ state: "resolved" }, { state: "blocked" }]);
      expect(readHistoryRow()).toMatchObject({
        total_attempts: 2,
        resolved_count: 1,
        blocked_count: 1,
        regression_count: 1,
        last_state: "blocked",
      });
    } finally {
      db.close();
    }
  });

  test("loop applies safe recommendations and feeds prior iteration context back into analysis", async () => {
    let analysisCalls = 0;
    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "Prompt wording should be tightened before structural changes.",
              recommendations: [
                {
                  id: "tighten-request-contract",
                  title: "Tighten the request contract",
                  priority: "high",
                  category: "prompt",
                  rationale: "Permission denials suggest requests are underspecified.",
                  evidence: ["permission denials are present"],
                  actions: [
                    {
                      type: "prompt_change",
                      description: "Clarify the opening operator guidance.",
                      targetFiles: [join(repoRoot, "AGENTS.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        expect(prompt).toContain("tighten-request-contract");
        expect(prompt).toContain("updated AGENTS guidance");
        if (analysisCalls === 2) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The next safe improvement is to refresh the README workflow copy.",
              recommendations: [
                {
                  id: "refresh-readme-workflow",
                  title: "Refresh README workflow copy",
                  priority: "medium",
                  category: "workflow",
                  rationale: "The guidance should reflect the tighter operator contract.",
                  evidence: ["the prompt contract was already tightened"],
                  actions: [
                    {
                      type: "workflow_change",
                      description: "Document the loop command in README.",
                      targetFiles: [join(repoRoot, "README.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "Only completed recommendations remain.",
            recommendations: [
              {
                id: "refresh-readme-workflow",
                title: "Refresh README workflow copy",
                priority: "medium",
                category: "workflow",
                rationale: "This was already resolved and should be filtered.",
                evidence: ["already applied"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "No-op",
                    targetFiles: [join(repoRoot, "README.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        if (prompt.includes("tighten-request-contract")) {
          writeFileSync(
            join(repoRoot, "AGENTS.md"),
            "# Agent instructions\n\nStart with scope, target command, and validation.\n",
          );
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "updated AGENTS guidance",
              changedFiles: ["AGENTS.md"],
              validation: [
                {
                  command: 'rg -n "target command" AGENTS.md',
                  outcome: "passed",
                  details: "found",
                },
              ],
              followUps: [],
            }),
            stderr: "",
          };
        }

        writeFileSync(
          join(repoRoot, "README.md"),
          "# Agent Smith\n\nUse `agent-smith loop --tool codex` for iterative tuning.\n",
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "updated README workflow copy",
            changedFiles: ["README.md"],
            validation: [
              {
                command: 'rg -n "agent-smith loop" README.md',
                outcome: "passed",
              },
            ],
            followUps: [],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The targeted file change matches the recommendation.",
            outcome: "resolved",
            rationale: "The requested wording was applied in the intended file.",
            continueLoop: true,
            nextFocus: "Move to the next safe recommendation.",
          }),
          stderr: "",
        };
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(payload.stopReason).toBe("no_auto_applicable_recommendations");
    expect(payload.completedRecommendationIds).toEqual(["tighten-request-contract", "refresh-readme-workflow"]);
    expect(payload.iterations.map((iteration) => iteration.recommendationId)).toEqual([
      "tighten-request-contract",
      "refresh-readme-workflow",
    ]);
    expect(readFileSync(join(repoRoot, "AGENTS.md"), "utf8")).toContain("target command");
    expect(readFileSync(join(repoRoot, "README.md"), "utf8")).toContain("agent-smith loop");
  });

  test("loop persists resolved outcomes and tracks regressions across runs", async () => {
    const firstPayload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "Tighten the operator contract first.",
              recommendations: [
                {
                  id: "tighten-request-contract",
                  title: "Tighten the request contract",
                  priority: "high",
                  category: "prompt",
                  rationale: "Permission denials suggest the initial prompt is weak.",
                  evidence: ["permission denials are present"],
                  actions: [
                    {
                      type: "prompt_change",
                      description: "Strengthen AGENTS guidance.",
                      targetFiles: [join(repoRoot, "AGENTS.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
          writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n\nState scope before execution.\n");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "updated AGENTS guidance",
              changedFiles: ["AGENTS.md"],
              validation: [],
              followUps: [],
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The file now matches the recommendation.",
            outcome: "resolved",
            rationale: "The requested text was added.",
            continueLoop: false,
            nextFocus: "",
          }),
          stderr: "",
        };
      },
      1,
    );

    expect(firstPayload.stopReason).toBe("completed");

    writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n");
    let secondAnalysisCalls = 0;
    const secondPayload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          secondAnalysisCalls += 1;
          expect(prompt).toContain("Historical recommendation outcomes from prior loop runs");
          expect(prompt).toContain("[resolved] tighten-request-contract: The file now matches the recommendation.");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The earlier fix regressed and needs to be restored.",
              recommendations: [
                {
                  id: "tighten-request-contract",
                  title: "Tighten the request contract",
                  priority: "high",
                  category: "prompt",
                  rationale: "The previously resolved prompt issue returned.",
                  evidence: ["the guidance regressed"],
                  actions: [
                    {
                      type: "prompt_change",
                      description: "Restore the stronger AGENTS guidance.",
                      targetFiles: [join(repoRoot, "AGENTS.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
          writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n\nState scope before execution.\n");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "restored AGENTS guidance",
              changedFiles: ["AGENTS.md"],
              validation: [],
              followUps: [],
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The regression was re-resolved.",
            outcome: "resolved",
            rationale: "The guidance is back in place.",
            continueLoop: false,
            nextFocus: "",
          }),
          stderr: "",
        };
      },
      1,
    );

    expect(secondAnalysisCalls).toBe(1);
    expect(secondPayload.stopReason).toBe("completed");
    expect(secondPayload.iterations.map((iteration) => iteration.recommendationId)).toEqual([
      "tighten-request-contract",
    ]);

    const history = readHistoryRow();
    expect(history).not.toBeNull();
    expect(history?.recommendation_id).toBe("tighten-request-contract");
    expect(history?.total_attempts).toBe(2);
    expect(history?.resolved_count).toBe(2);
    expect(history?.regression_count).toBe(1);
    expect(history?.last_state).toBe("resolved");
    expect(history?.last_summary).toBe("The regression was re-resolved.");
  });

  test("loop skips recommendations that already stalled on a prior run", async () => {
    let firstAnalysisCalls = 0;
    const firstPayload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          firstAnalysisCalls += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "README workflow guidance needs cleanup.",
              recommendations: [
                {
                  id: "refresh-readme-workflow",
                  title: "Refresh README workflow copy",
                  priority: "medium",
                  category: "workflow",
                  rationale: "The workflow description is stale.",
                  evidence: ["README guidance is incomplete"],
                  actions: [
                    {
                      type: "workflow_change",
                      description: "Refresh the README workflow section.",
                      targetFiles: [join(repoRoot, "README.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
          writeFileSync(join(repoRoot, "README.md"), `# Agent Smith\n\nAttempt ${firstAnalysisCalls}\n`);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: `updated README attempt ${firstAnalysisCalls}`,
              changedFiles: ["README.md"],
              validation: [],
              followUps: [],
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The edits did not address the workflow gap.",
            outcome: "partial",
            rationale: "The README still lacks the required workflow detail.",
            continueLoop: true,
            nextFocus: "Try one more focused README update.",
          }),
          stderr: "",
        };
      },
      3,
    );

    expect(firstPayload.stopReason).toBe("stalled");

    let secondAnalysisCalls = 0;
    const secondPayload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          secondAnalysisCalls += 1;
          expect(prompt).toContain("[stalled] refresh-readme-workflow: The edits did not address the workflow gap.");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The same README recommendation still appears in the analysis.",
              recommendations: [
                {
                  id: "refresh-readme-workflow",
                  title: "Refresh README workflow copy",
                  priority: "medium",
                  category: "workflow",
                  rationale: "The workflow copy is still stale.",
                  evidence: ["README guidance is incomplete"],
                  actions: [
                    {
                      type: "workflow_change",
                      description: "Refresh the README workflow section.",
                      targetFiles: [join(repoRoot, "README.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 1,
          stdout: "",
          stderr: "should not reach apply/evaluate for stalled history",
        };
      },
      1,
    );

    expect(secondAnalysisCalls).toBe(1);
    expect(secondPayload.stopReason).toBe("no_auto_applicable_recommendations");
    expect(secondPayload.iterations).toEqual([]);

    const history = readHistoryRow();
    expect(history?.recommendation_id).toBe("refresh-readme-workflow");
    expect(history?.stalled_count).toBe(1);
    expect(history?.last_state).toBe("stalled");
    expect(history?.total_attempts).toBe(2);
  });

  test("loop uses full history when filtering older stalled recommendations", async () => {
    const paths = resolvePaths(process.env);
    const stalledRecommendation = makeRecommendation(repoRoot, "stalled-readme-gap", "README.md");
    syncSeenRecommendations(paths, {
      repoRoot,
      tool: "codex",
      runId: "seed-stalled",
      recommendations: [stalledRecommendation],
    });
    recordRecommendationOutcome({
      paths,
      repoRoot,
      tool: "codex",
      runId: "seed-stalled",
      iterationIndex: 1,
      recommendation: stalledRecommendation,
      state: "stalled",
      applySummary: "Attempted the README update.",
      evaluationSummary: "The gap is still stalled.",
      changedFiles: ["README.md"],
    });

    await Bun.sleep(10);

    const fillerRecommendations = Array.from({ length: 20 }, (_, index) =>
      makeRecommendation(repoRoot, `filler-${index + 1}`, `filler-${index + 1}.md`),
    );
    syncSeenRecommendations(paths, {
      repoRoot,
      tool: "codex",
      runId: "seed-fillers",
      recommendations: fillerRecommendations,
    });

    const payload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "One older stalled recommendation and one fresh recommendation are present.",
              recommendations: [
                stalledRecommendation,
                makeRecommendation(repoRoot, "fresh-readme-guidance", "README.md"),
              ],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
          if (prompt.includes("stalled-readme-gap")) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: "stalled recommendation should have been skipped",
            };
          }

          writeFileSync(join(repoRoot, "README.md"), "# Agent Smith\n\nFresh README guidance.\n");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "Applied the fresh README guidance.",
              changedFiles: ["README.md"],
              validation: [],
              followUps: [],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The fresh recommendation was resolved.",
              outcome: "resolved",
              rationale: "The new README guidance landed in the target file.",
              continueLoop: false,
              nextFocus: "",
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 1,
          stdout: "",
          stderr: "unexpected prompt",
        };
      },
      1,
    );

    expect(payload.stopReason).toBe("completed");
    expect(payload.iterations).toHaveLength(1);
    expect(payload.iterations[0]?.recommendationId).toBe("fresh-readme-guidance");
  });

  test("loop skips already completed recommendation ids even when the action payload changes", async () => {
    let analysisCalls = 0;

    const payload = await runLoopCli(
      repoRoot,
      ({ prompt }) => {
        if (prompt.includes("You are Agent Smith's reasoning engine.")) {
          analysisCalls += 1;

          if (analysisCalls === 1) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                summary: "Tighten the request contract first, then refresh the README.",
                recommendations: [
                  {
                    id: "tighten-request-contract",
                    title: "Tighten the request contract",
                    priority: "high",
                    category: "prompt",
                    rationale: "The opening guidance is too loose.",
                    evidence: ["operators need a stronger prompt contract"],
                    actions: [
                      {
                        type: "prompt_change",
                        description: "Update AGENTS.md with the expected request shape.",
                        targetFiles: [join(repoRoot, "AGENTS.md")],
                        safeToAutoApply: true,
                      },
                    ],
                  },
                  makeRecommendation(repoRoot, "refresh-readme-guidance", "README.md"),
                ],
              }),
              stderr: "",
            };
          }

          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The prior prompt recommendation appears again with a different payload.",
              recommendations: [
                {
                  id: "tighten-request-contract",
                  title: "Tighten the request contract",
                  priority: "high",
                  category: "prompt",
                  rationale: "The model restated the same recommendation with a broader action set.",
                  evidence: ["the recommendation id is unchanged"],
                  actions: [
                    {
                      type: "prompt_change",
                      description: "Update AGENTS.md with the expected request shape.",
                      targetFiles: [join(repoRoot, "AGENTS.md")],
                      safeToAutoApply: true,
                    },
                    {
                      type: "workflow_change",
                      description: "Mirror the contract update in README.md.",
                      targetFiles: [join(repoRoot, "README.md")],
                      safeToAutoApply: true,
                    },
                  ],
                },
                makeRecommendation(repoRoot, "refresh-readme-guidance", "README.md"),
              ],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
          if (prompt.includes("AGENTS.md")) {
            writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n\nState scope before execution.\n");
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                summary: "updated AGENTS guidance",
                changedFiles: ["AGENTS.md"],
                validation: [],
                followUps: [],
              }),
              stderr: "",
            };
          }

          writeFileSync(join(repoRoot, "README.md"), "# Agent Smith\n\nFresh README guidance.\n");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "updated README guidance",
              changedFiles: ["README.md"],
              validation: [],
              followUps: [],
            }),
            stderr: "",
          };
        }

        if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              summary: "The requested file change landed.",
              outcome: "resolved",
              rationale: "The target file now reflects the recommendation.",
              continueLoop: true,
              nextFocus: "Move to the next recommendation.",
            }),
            stderr: "",
          };
        }

        return {
          exitCode: 1,
          stdout: "",
          stderr: "unexpected prompt",
        };
      },
      2,
    );

    expect(payload.stopReason).toBe("max_iterations");
    expect(payload.completedRecommendationIds).toEqual(["tighten-request-contract", "refresh-readme-guidance"]);
    expect(payload.iterations.map((iteration) => iteration.recommendationId)).toEqual([
      "tighten-request-contract",
      "refresh-readme-guidance",
    ]);
  });

  test("recommendation fingerprints stay stable when action order changes", () => {
    const paths = resolvePaths(process.env);
    const firstOrdering: ImprovementRecommendation = {
      id: "stabilize-fingerprint-order",
      title: "Stabilize fingerprint ordering",
      priority: "medium",
      category: "workflow",
      rationale: "Equivalent recommendations should reuse history regardless of action order.",
      evidence: ["action order from the agent can vary"],
      actions: [
        {
          type: "workflow_change",
          description: "Update the README guidance.",
          targetFiles: [join(repoRoot, "README.md")],
          safeToAutoApply: true,
        },
        {
          type: "prompt_change",
          description: "Update the AGENTS guidance.",
          targetFiles: [join(repoRoot, "AGENTS.md")],
          safeToAutoApply: false,
        },
      ],
    };
    const secondOrdering: ImprovementRecommendation = {
      ...firstOrdering,
      actions: [...firstOrdering.actions].reverse(),
    };

    const firstFingerprint = recommendationFingerprint(repoRoot, firstOrdering);
    const secondFingerprint = recommendationFingerprint(repoRoot, secondOrdering);
    expect(firstFingerprint).toBe(secondFingerprint);

    syncSeenRecommendations(paths, {
      repoRoot,
      tool: "codex",
      runId: "seed-first-ordering",
      recommendations: [firstOrdering],
    });
    recordRecommendationOutcome({
      paths,
      repoRoot,
      tool: "codex",
      runId: "seed-first-ordering",
      iterationIndex: 1,
      recommendation: firstOrdering,
      state: "stalled",
      applySummary: "Applied the first ordering.",
      evaluationSummary: "The first ordering stalled.",
      changedFiles: ["README.md", "AGENTS.md"],
    });
    syncSeenRecommendations(paths, {
      repoRoot,
      tool: "codex",
      runId: "seed-second-ordering",
      recommendations: [secondOrdering],
    });

    const history = loadRecommendationHistory(paths, {
      repoRoot,
      tool: "codex",
      limit: null,
    });

    expect(history.byFingerprint.size).toBe(1);
    expect(history.blockedFingerprints.has(secondFingerprint)).toBe(true);
    expect(history.byFingerprint.get(secondFingerprint)?.recommendationId).toBe("stabilize-fingerprint-order");
  });

  test("loop stops immediately when evaluation reports a blocked recommendation", async () => {
    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The repository-level guidance conflicts with the current hook behavior.",
            recommendations: [
              {
                id: "clarify-hook-boundary",
                title: "Clarify hook boundary",
                priority: "high",
                category: "workflow",
                rationale: "The current instructions need a coordinated hook change.",
                evidence: ["session hooks and docs disagree"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "Document the intended hook boundary in AGENTS.md.",
                    targetFiles: [join(repoRoot, "AGENTS.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        writeFileSync(join(repoRoot, "AGENTS.md"), "# Agent instructions\n\nHooks require repo-owner signoff.\n");
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "Documented the hook boundary.",
            changedFiles: ["AGENTS.md"],
            validation: [],
            followUps: ["Confirm the boundary with the owning team."],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The change documents the issue but cannot resolve the underlying hook conflict.",
            outcome: "blocked",
            rationale: "This needs a coordinated code change outside the current safe scope.",
            continueLoop: false,
            nextFocus: "Escalate to the hook owner.",
          }),
          stderr: "",
        };
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(payload.stopReason).toBe("blocked");
    expect(payload.completedRecommendationIds).toEqual([]);
    expect(payload.blockedRecommendationIds).toEqual(["clarify-hook-boundary"]);
    expect(payload.iterations).toHaveLength(1);
    expect(payload.iterations[0]?.evaluation.outcome).toBe("blocked");
  });

  test("loop stops before evaluation when an apply step reports no effective changes", async () => {
    let evaluationCalled = false;

    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The README should mention the validation command.",
            recommendations: [
              {
                id: "mention-validation-command",
                title: "Mention the validation command",
                priority: "medium",
                category: "workflow",
                rationale: "Operators should know what to run after a config edit.",
                evidence: ["README omits validation guidance"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "Document the validation command in README.",
                    targetFiles: [join(repoRoot, "README.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "No changes were necessary after inspecting the file.",
            changedFiles: [],
            validation: [],
            followUps: ["Double-check whether the recommendation is stale."],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        evaluationCalled = true;
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(payload.stopReason).toBe("no_changes_applied");
    expect(payload.iterations).toEqual([]);
    expect(evaluationCalled).toBe(false);
  });

  test("failed validation blocks resolution and ignores malformed entries", async () => {
    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The README should document the loop validation command.",
            recommendations: [
              {
                id: "document-loop-validation",
                title: "Document loop validation",
                priority: "medium",
                category: "workflow",
                rationale: "The workflow is missing the validation command.",
                evidence: ["README lacks a validation example"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "Add the validation command to README.",
                    targetFiles: [join(repoRoot, "README.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        writeFileSync(
          join(repoRoot, "README.md"),
          "# Agent Smith\n\nValidate loop changes with `rtk bun test agent-smith-app/tests/loop.test.ts`.\n",
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "Added the loop validation command to README.",
            changedFiles: ["README.md"],
            validation: [
              {
                command: "rtk bun test agent-smith-app/tests/loop.test.ts",
                outcome: "failed",
                details: "1 failing assertion",
              },
              {
                command: 42,
                outcome: "passed",
              },
              {
                command: "rtk bun test",
                outcome: "broken",
              },
              "not-an-object",
            ],
            followUps: ["Fix the failing assertion before relying on the loop output."],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The documentation change landed, but the focused test still fails.",
            outcome: "resolved",
            rationale: "The target file was updated even though the validation command reported a failure.",
            continueLoop: false,
            nextFocus: "Triage the failing loop test separately.",
          }),
          stderr: "",
        };
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(payload.stopReason).toBe("blocked");
    expect(payload.completedRecommendationIds).toEqual([]);
    expect(readHistoryRow()?.last_state).toBe("blocked");
    expect(payload.iterations).toHaveLength(1);
    expect(payload.iterations[0]?.apply.validation).toEqual([
      {
        command: "rtk bun test agent-smith-app/tests/loop.test.ts",
        outcome: "failed",
        details: "1 failing assertion",
      },
    ]);
  });

  test("loop can stop with a partial evaluation when the next step is manual", async () => {
    let analysisCalls = 0;

    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        analysisCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The README should explain when to stop the loop.",
            recommendations: [
              {
                id: "document-manual-stop",
                title: "Document manual stop guidance",
                priority: "medium",
                category: "workflow",
                rationale: "Operators need a clear handoff rule for partial fixes.",
                evidence: ["README lacks a manual stop note"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "Add a manual stop note to README.",
                    targetFiles: [join(repoRoot, "README.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        writeFileSync(
          join(repoRoot, "README.md"),
          "# Agent Smith\n\nStop the loop and hand off once the remaining work needs a human decision.\n",
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "Added manual stop guidance to README.",
            changedFiles: ["README.md"],
            validation: [],
            followUps: ["Have an operator confirm the wording."],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The doc now explains the handoff, but the broader workflow still needs manual review.",
            outcome: "partial",
            rationale:
              "The immediate wording landed, but the remaining resolution is outside the safe auto-apply scope.",
            continueLoop: false,
            nextFocus: "Ask the maintainer to review the remaining workflow.",
          }),
          stderr: "",
        };
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(analysisCalls).toBe(1);
    expect(payload.stopReason).toBe("completed");
    expect(payload.completedRecommendationIds).toEqual([]);
    expect(payload.iterations).toHaveLength(1);
    expect(payload.iterations[0]?.evaluation.outcome).toBe("partial");
    expect(payload.iterations[0]?.evaluation.continueLoop).toBe(false);
  });

  test("loop stalls after the same recommendation fails twice", async () => {
    let analysisCalls = 0;
    let applyCalls = 0;

    const payload = await runLoopCli(repoRoot, ({ prompt }) => {
      if (prompt.includes("You are Agent Smith's reasoning engine.")) {
        analysisCalls += 1;
        if (analysisCalls === 2) {
          expect(prompt).toContain("evaluation=partial");
          expect(prompt).toContain("attempted README clarification");
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The README wording still needs refinement.",
            recommendations: [
              {
                id: "tighten-readme-loop-guidance",
                title: "Tighten README loop guidance",
                priority: "medium",
                category: "workflow",
                rationale: "The guidance remains vague after the first pass.",
                evidence: ["README wording is still vague"],
                actions: [
                  {
                    type: "workflow_change",
                    description: "Clarify the README loop guidance.",
                    targetFiles: [join(repoRoot, "README.md")],
                    safeToAutoApply: true,
                  },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are applying one Agent Smith improvement recommendation")) {
        applyCalls += 1;
        if (applyCalls === 1) {
          writeFileSync(join(repoRoot, "README.md"), "# Agent Smith\n\nFirst attempt at README clarification.\n");
        } else {
          writeFileSync(
            join(repoRoot, "README.md"),
            "# Agent Smith\n\nFirst attempt at README clarification.\nSecond attempt at README clarification.\n",
          );
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "attempted README clarification",
            changedFiles: ["README.md"],
            validation: [],
            followUps: ["The loop wording may still be ambiguous."],
          }),
          stderr: "",
        };
      }

      if (prompt.includes("You are evaluating whether a just-applied Agent Smith improvement")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            summary: "The wording changed, but the recommendation is still not resolved.",
            outcome: "partial",
            rationale: "The edits did not fully address the underlying ambiguity.",
            continueLoop: true,
            nextFocus: "Try one more targeted clarification.",
          }),
          stderr: "",
        };
      }

      return {
        exitCode: 1,
        stdout: "",
        stderr: "unexpected prompt",
      };
    });

    expect(payload.stopReason).toBe("stalled");
    expect(payload.completedRecommendationIds).toEqual([]);
    expect(payload.blockedRecommendationIds).toEqual([]);
    expect(payload.iterations).toHaveLength(2);
    expect(payload.iterations.map((iteration) => iteration.recommendationId)).toEqual([
      "tighten-readme-loop-guidance",
      "tighten-readme-loop-guidance",
    ]);
  });

  async function review(args: string[], runAgent?: AgentRunner, code = 0) {
    const { io, getStdout } = createIo();
    const status = await runCli(["review", ...args, "--format", "json"], io, {
      loop: {
        repoRoot,
        runAgent:
          runAgent ??
          (() => {
            throw new Error("Unexpected host invocation");
          }),
      },
    });
    expect(status).toBe(code);
    return JSON.parse(getStdout());
  }

  function defer(...files: string[]) {
    return deferAs("settings", ...files);
  }

  function deferAs(recommendationId: string, ...files: string[]) {
    const item = makeRecommendation(repoRoot, recommendationId, "ignored");
    item.signal = "permissionDenials";
    item.actions = files.map((file) => ({
      type: "config_change",
      description: `Edit ${file}`,
      targetFiles: [file],
      safeToAutoApply: false,
    }));
    return runLoopCli(repoRoot, ({ phase }) => {
      expect(phase).toBe("analysis");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ summary: "Check settings", recommendations: [item] }),
        stderr: "",
      };
    });
  }

  test("queues deferred actions once, scopes decisions and approves only the selected action", async () => {
    const first = await defer("settings.json", "other.json");
    const ids = first.review[0].reviewIds;
    expect(ids).toHaveLength(2);
    const [id, other] = ids.map(String);
    expect((await defer("settings.json", "other.json")).review[0].reviewIds).toEqual(ids);
    expect(await review(["list"])).toHaveLength(2);
    expect(await review(["list", "--repo-root", home])).toEqual([]);
    expect(await review(["list", "--tool", "pi"])).toEqual([]);
    await expect(review(["approve", id, "--tool", "pi"])).rejects.toThrow("not found");
    await expect(review(["approve", id, "--repo-root", home])).rejects.toThrow("not found");
    expect((await review(["show", id])).recommendation.evidence).toEqual(["Evidence for settings"]);
    expect((await review(["dismiss", other])).status).toBe("dismissed");
    expect((await defer("settings.json", "other.json")).review[0].reviewIds).toEqual([ids[0]]);
    expect(await review([])).toHaveLength(1);
    expect(await review(["list", "--all"])).toHaveLength(2);
    await expect(review(["approve", other])).rejects.toThrow("dismissed");
    expect((await review(["reopen", other])).status).toBe("pending");
    const phases: string[] = [];
    const result = await review(["approve", id], ({ phase, prompt, tool }) => {
      expect(tool).toBe("codex");
      expect(prompt).not.toContain("other.json");
      expect(prompt).toContain("settings.json");
      phases.push(phase ?? "unknown");
      if (phase === "apply") {
        const db = new Database(resolvePaths().dbFile, { readonly: true });
        expect(db.query("SELECT status FROM review_queue WHERE id=?").get(id)).toEqual({ status: "applying" });
        db.close();
        writeFileSync(join(repoRoot, "settings.json"), "{}");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ summary: "edited", validation: [{ command: "check", outcome: "passed" }] }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ summary: "done", outcome: "resolved", rationale: "ok", continueLoop: true }),
        stderr: "",
      };
    });
    expect(phases).toEqual(["apply", "evaluation"]);
    expect(result.apply.changedFiles).toEqual(["settings.json"]);
    expect(result.state).toBe("resolved");
    expect((await review(["show", id])).status).toBe("resolved");
    await expect(review(["approve", id])).rejects.toThrow("resolved");
    const db = new Database(resolvePaths().dbFile, { readonly: true });
    expect(db.query("SELECT * FROM review_claims").all()).toEqual([]);
    expect(
      db.query("SELECT state,signal FROM recommendation_attempts JOIN recommendation_signals ON attempt_id=id").all(),
    ).toEqual([{ state: "resolved", signal: "permissionDenials" }]);
    db.close();
  });

  test("keeps decisions across generated ID changes without superseding unrelated proposals", async () => {
    const [dismissed, pending] = (await defer("a.md", "b.md")).review[0].reviewIds;
    await review(["dismiss", String(dismissed)]);
    const [unrelated] = (await deferAs("other", "other.md")).review[0].reviewIds;
    const next = await deferAs("renamed", "b.md", "a.md");
    expect(next.review[0].reviewIds).toEqual([pending]);
    expect((await review(["show", String(unrelated)])).status).toBe("pending");
    expect(await review(["list", "--all"])).toHaveLength(3);
    writeFileSync(join(repoRoot, "a.md"), "new content");
    const changed = await deferAs("renamed", "a.md");
    expect(changed.review[0].reviewIds[0]).not.toBe(dismissed);
    expect((await review(["show", String(pending)])).status).toBe("stale");
  });

  test("recovers abandoned approvals only after inspection and never reopens changed targets", async () => {
    const [live, abandoned, edited] = (await defer("live.md", "abandoned.md", "edited.md")).review[0].reviewIds;
    claimReview(resolvePaths(), repoRoot, live);
    await expect(review(["recover", String(live), "--inspected"])).rejects.toThrow("still running");
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import {claimReview} from "./src/lib/review-queue";
      import {resolvePaths} from "./src/lib/paths";
      for (const id of [${abandoned},${edited}]) claimReview(resolvePaths(),process.env.REVIEW_ROOT,id);
    `,
      ],
      { cwd: join(import.meta.dir, ".."), env: { ...process.env, REVIEW_ROOT: repoRoot } },
    );
    expect(child.exitCode).toBe(0);
    writeFileSync(join(repoRoot, "edited.md"), "unverified change");
    await expect(review(["recover", String(abandoned)])).rejects.toThrow("--inspected");
    await expect(review(["recover", String(abandoned), "--tool", "pi", "--inspected"])).rejects.toThrow("not found");
    for (const id of [abandoned, edited]) {
      expect((await review(["recover", String(id), "--inspected"])).status).toBe("blocked");
      await expect(review(["approve", String(id)])).rejects.toThrow("blocked");
    }
    expect((await review(["reopen", String(abandoned)])).status).toBe("pending");
    await expect(review(["reopen", String(edited)])).rejects.toThrow("Targets changed");
    await expect(review(["recover", String(abandoned), "--inspected"])).rejects.toThrow("pending");
    const db = new Database(resolvePaths().dbFile);
    db.run("DELETE FROM review_claims WHERE review_id=?", [live]);
    db.close();
    await expect(review(["recover", String(live), "--inspected"])).rejects.toThrow("Cannot verify");
    expect((await review(["show", String(live)])).status).toBe("applying");
  });

  test("rejects stale targets, symlinks, superseded actions, manual proposals and expired reviews", async () => {
    const { review: queued } = await defer("README.md", "new.md", "linked/file", "../outside", "old.md", "timed");
    const [edit, created, linked, outside, old, timed] = queued[0].reviewIds.map(String);
    writeFileSync(join(repoRoot, "README.md"), "changed");
    writeFileSync(join(repoRoot, "new.md"), "created");
    symlinkSync(home, join(repoRoot, "linked"));
    for (const id of [edit, created, linked]) {
      expect((await review(["show", id])).status).toBe("stale");
      await expect(review(["approve", id])).rejects.toThrow("Targets changed");
    }
    await expect(review(["approve", outside])).rejects.toThrow("manual review");
    const db = new Database(resolvePaths().dbFile);
    db.run("UPDATE review_queue SET created_at='2020-01-01T00:00:00Z' WHERE id=?", [timed]);
    db.close();
    await expect(review(["approve", timed])).rejects.toThrow("30 days");
    const next = await defer("README.md", "timed");
    expect(next.review[0].reviewIds.every((id) => !queued[0].reviewIds.includes(id))).toBe(true);
    await expect(review(["approve", old])).rejects.toThrow("Superseded");
    await review(["dismiss", old]);
    await expect(review(["reopen", old])).rejects.toThrow("Superseded");
  });

  test("approval records failed checks and interrupted attempts and never retries implicitly", async () => {
    const [id, interrupted] = (await defer("a.md", "b.md")).review[0].reviewIds.map(String);
    const result = await review(
      ["approve", id],
      ({ phase }) => {
        expect(phase).toBe("apply");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ summary: "bad", validation: [{ command: "check", outcome: "failed" }] }),
          stderr: "",
        };
      },
      1,
    );
    expect(result.state).toBe("blocked");
    expect((await review(["show", id])).status).toBe("blocked");
    await expect(
      review(["approve", interrupted], () => {
        writeFileSync(join(repoRoot, "b.md"), "partial edit");
        throw new Error("interrupted host");
      }),
    ).rejects.toThrow("interrupted host");
    expect((await review(["show", interrupted])).status).toBe("blocked");
    await expect(review(["reopen", interrupted])).rejects.toThrow("Targets changed");
    expect((await review(["reopen", id])).status).toBe("pending");
    const db = new Database(resolvePaths().dbFile, { readonly: true });
    expect(db.query("SELECT state,changed_files_json FROM recommendation_attempts ORDER BY id").all()).toEqual([
      { state: "blocked", changed_files_json: "[]" },
      { state: "blocked", changed_files_json: '["b.md"]' },
    ]);
    db.close();
  });
  test("keeps structural and out-of-tree actions for review and detects a falsely claimed edit", async () => {
    const recommendation = makeRecommendation(repoRoot, "wording", "README.md");
    const action = recommendation.actions[0];
    recommendation.actions.push(
      { ...action, description: "outside", targetFiles: ["../outside.md"] },
      { ...action, description: "configuration", type: "config_change", targetFiles: [".codex/config.toml"] },
      { ...action, description: "requires consent", safeToAutoApply: false },
      { ...action, description: "escaped", targetFiles: ["linked/settings.md"] },
    );
    symlinkSync(home, join(repoRoot, "linked"));
    const result = await runLoopCli(repoRoot, ({ prompt, phase }) => {
      if (phase === "analysis")
        return {
          exitCode: 0,
          stdout: JSON.stringify({ summary: "review", recommendations: [recommendation] }),
          stderr: "",
        };
      expect(phase).toBe("apply");
      expect(prompt).not.toContain("outside.md");
      expect(prompt).not.toContain("config.toml");
      expect(prompt).not.toContain("requires consent");
      expect(prompt).not.toContain("linked/settings.md");
      return {
        exitCode: 0,
        stdout: JSON.stringify({ summary: "claimed edit", changedFiles: ["README.md"], followUps: ["inspect"] }),
        stderr: "",
      };
    });
    expect(result.stopReason).toBe("no_changes_applied");
    expect(result.noChange?.followUps).toEqual(["inspect"]);
    expect(result.review[0]?.actions).toHaveLength(4);
    expect(result.review[0]?.actions.every((action) => !action.safeToAutoApply)).toBe(true);
    expect(result.completedRecommendationIds).toEqual([]);
  });
});
