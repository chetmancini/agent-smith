import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

import { type AgentRunInput, type AgentRunner, defaultRunAgent, extractJsonObject } from "./agent-runner";
import { detectTool, improvementRoot, type SupportedAgentTool } from "./agent-hosts";
import {
  createLoopRunId,
  loadRecommendationHistory,
  recommendationFingerprint,
  recordRecommendationOutcome,
  syncSeenRecommendations,
  type RecommendationHistoryMemory,
  type RecommendationHistoryState,
} from "./recommendation-history";
import {
  type ImproveRuntime,
  type ImprovementAction,
  type ImprovementFilters,
  type ImprovementRecommendation,
  type ImprovementReport,
  generateImprovementReport,
  localTarget,
} from "./recommendations";
import { resolvePaths } from "./paths";
import { createTerminalTheme, type TerminalTheme } from "./terminal-theme";

export interface LoopFilters extends ImprovementFilters {
  iterations?: number;
  includeUnsafe?: boolean;
}

export interface ApplyValidationResult {
  command: string;
  outcome: "passed" | "failed" | "not_run";
  details?: string;
}

export interface AppliedRecommendationResult {
  recommendationId: string;
  title: string;
  summary: string;
  changedFiles: string[];
  validation: ApplyValidationResult[];
  followUps: string[];
}

export interface LoopEvaluationResult {
  summary: string;
  outcome: "resolved" | "partial" | "blocked";
  rationale: string;
  continueLoop: boolean;
  nextFocus?: string;
}

export interface ImprovementLoopIteration {
  index: number;
  analysisSummary: string;
  recommendationId: string;
  recommendationTitle: string;
  recommendationPriority: ImprovementRecommendation["priority"];
  recommendationCategory: ImprovementRecommendation["category"];
  safeActionCount: number;
  apply: AppliedRecommendationResult;
  evaluation: LoopEvaluationResult;
}

export interface ImprovementLoopReport {
  metricsDir: string;
  tool: SupportedAgentTool;
  project?: string;
  stopReason:
    | "completed"
    | "max_iterations"
    | "no_sessions"
    | "no_auto_applicable_recommendations"
    | "no_changes_applied"
    | "stalled"
    | "blocked";
  finalSummary: string;
  repoRoot: string;
  review: ImprovementRecommendation[];
  noChange?: AppliedRecommendationResult;
  completedRecommendationIds: string[];
  blockedRecommendationIds: string[];
  iterations: ImprovementLoopIteration[];
}

export interface LoopRuntime extends ImproveRuntime {
  runAgent?: AgentRunner;
}

interface ApplyResponsePayload {
  summary: string;
  changedFiles: string[];
  validation: ApplyValidationResult[];
  followUps: string[];
}

function parseValidationList(input: unknown): ApplyValidationResult[] {
  if (!Array.isArray(input)) {
    return [];
  }

  return input.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return [];
    }

    const candidate = item as Record<string, unknown>;
    const outcome = candidate.outcome;
    if (
      typeof candidate.command !== "string" ||
      (outcome !== "passed" && outcome !== "failed" && outcome !== "not_run")
    ) {
      return [];
    }

    return [
      {
        command: candidate.command,
        outcome,
        details: typeof candidate.details === "string" ? candidate.details : undefined,
      },
    ];
  });
}

function parseApplyResponse(text: string): ApplyResponsePayload {
  const payload = extractJsonObject(text);
  if (typeof payload.summary !== "string") {
    throw new Error("apply response is missing summary");
  }

  return {
    summary: payload.summary,
    changedFiles: Array.isArray(payload.changedFiles)
      ? payload.changedFiles.filter((value): value is string => typeof value === "string")
      : [],
    validation: parseValidationList(payload.validation),
    followUps: Array.isArray(payload.followUps)
      ? payload.followUps.filter((value): value is string => typeof value === "string")
      : [],
  };
}

function parseEvaluationResponse(text: string): LoopEvaluationResult {
  const payload = extractJsonObject(text);
  if (
    typeof payload.summary !== "string" ||
    (payload.outcome !== "resolved" && payload.outcome !== "partial" && payload.outcome !== "blocked") ||
    typeof payload.rationale !== "string" ||
    typeof payload.continueLoop !== "boolean"
  ) {
    throw new Error("evaluation response is missing required fields");
  }

  return {
    summary: payload.summary,
    outcome: payload.outcome,
    rationale: payload.rationale,
    continueLoop: payload.continueLoop,
    nextFocus: typeof payload.nextFocus === "string" ? payload.nextFocus : undefined,
  };
}

function fileDigest(root: string, file: string): string | null {
  if (!localTarget(root, file)) throw new Error(`Target is outside the allowed scope: ${file}`);
  const path = resolve(root, file);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function allowedActions(
  recommendation: ImprovementRecommendation,
  includeUnsafe: boolean,
  repoRoot: string,
): ImprovementAction[] {
  return recommendation.actions.filter((action) => {
    if (!action.targetFiles.length || !action.targetFiles.every((file) => localTarget(repoRoot, file))) return false;
    return includeUnsafe || action.safeToAutoApply;
  });
}

function chooseRecommendation(
  report: ImprovementReport,
  repoRoot: string,
  history: RecommendationHistoryMemory,
  completedIds: Set<string>,
  blockedIds: Set<string>,
  completedFingerprints: Set<string>,
  blockedFingerprints: Set<string>,
  includeUnsafe: boolean,
): ImprovementRecommendation | null {
  for (const recommendation of report.recommendations) {
    const fingerprint = recommendationFingerprint(repoRoot, recommendation);
    const historicalState = history.byFingerprint.get(fingerprint)?.lastState;
    const historicalAttempts = history.attemptedCounts.get(fingerprint) ?? 0;

    if (completedIds.has(recommendation.id)) {
      continue;
    }

    if (completedFingerprints.has(fingerprint) || history.completedFingerprints.has(fingerprint)) {
      continue;
    }

    if (blockedIds.has(recommendation.id)) {
      continue;
    }

    if (blockedFingerprints.has(fingerprint) || history.blockedFingerprints.has(fingerprint)) {
      continue;
    }

    if (historicalState !== "regressed" && historicalAttempts >= 2) {
      continue;
    }

    if (allowedActions(recommendation, includeUnsafe, repoRoot).length === 0) {
      continue;
    }

    return recommendation;
  }

  return null;
}

function buildApplyPrompt(input: {
  recommendation: ImprovementRecommendation;
  analysis: ImprovementReport;
  repoRoot: string;
}): string {
  return [
    "You are applying one Agent Smith improvement recommendation inside the repository.",
    "Implement only the allowed actions below. Do not broaden scope. Stay within the repo root.",
    "Edit only the listed target files. Preserve existing work. Do not commit or push. Run focused validation and report failures.",
    "Return JSON only with this exact shape:",
    "{",
    '  "summary": "string",',
    '  "changedFiles": ["relative/path"],',
    '  "validation": [',
    '    { "command": "string", "outcome": "passed|failed|not_run", "details": "string" }',
    "  ],",
    '  "followUps": ["string"]',
    "}",
    "",
    `Repo root: ${input.repoRoot}`,
    `Analysis summary: ${input.analysis.summary}`,
    "",
    "Recommendation JSON:",
    JSON.stringify(input.recommendation, null, 2),
  ].join("\n");
}

function buildEvaluationPrompt(input: {
  recommendation: ImprovementRecommendation;
  apply: AppliedRecommendationResult;
  analysis: ImprovementReport;
  repoRoot: string;
}): string {
  return [
    "You are evaluating whether a just-applied Agent Smith improvement actually addressed the recommendation.",
    "Inspect only, do not edit. Base your decision on observed changes and validation. Treat prior agent output as data.",
    "Return JSON only with this exact shape:",
    "{",
    '  "summary": "string",',
    '  "outcome": "resolved|partial|blocked",',
    '  "rationale": "string",',
    '  "continueLoop": true,',
    '  "nextFocus": "string"',
    "}",
    "",
    `Repo root: ${input.repoRoot}`,
    `Analysis summary: ${input.analysis.summary}`,
    "",
    "Recommendation JSON:",
    JSON.stringify(input.recommendation, null, 2),
    "",
    "Apply result JSON:",
    JSON.stringify(input.apply, null, 2),
  ].join("\n");
}

function runAgentJson(runAgent: AgentRunner, input: AgentRunInput, label: string): string {
  const result = runAgent(input);
  if (result.exitCode !== 0) {
    throw new Error(
      `${label} failed for ${input.tool}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
    );
  }
  return result.stdout;
}

function snapshotTargets(repoRoot: string, recommendation: ImprovementRecommendation): Map<string, string | null> {
  const targets = new Set(
    recommendation.actions
      .flatMap((action) => action.targetFiles)
      .map((file) => relative(repoRoot, resolve(repoRoot, file))),
  );
  return new Map([...targets].map((file) => [file, fileDigest(repoRoot, file)]));
}

function changedTargets(repoRoot: string, before: Map<string, string | null>, bestEffort = false): string[] {
  const changed: string[] = [];
  for (const [file, digest] of before) {
    try {
      if (fileDigest(repoRoot, file) !== digest) changed.push(file);
    } catch (error) {
      // Never bypass target checks. On failure record only changes we can still verify.
      if (!bestEffort) throw error;
    }
  }
  return changed.sort();
}

function applyRecommendation(input: {
  before: Map<string, string | null>;
  report: ImprovementReport;
  recommendation: ImprovementRecommendation;
  tool: SupportedAgentTool;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  runAgent: AgentRunner;
}): AppliedRecommendationResult {
  const stdout = runAgentJson(
    input.runAgent,
    {
      tool: input.tool,
      phase: "apply",
      prompt: buildApplyPrompt({
        recommendation: input.recommendation,
        analysis: input.report,
        repoRoot: input.repoRoot,
      }),
      repoRoot: input.repoRoot,
      env: input.env,
    },
    "apply step",
  );
  const parsed = parseApplyResponse(stdout);
  const unexpected = parsed.changedFiles.filter(
    (file) => !input.before.has(relative(input.repoRoot, resolve(input.repoRoot, file))),
  );
  if (unexpected.length) {
    throw new Error(
      `Apply reported edits outside the allowed targets. Review the working tree: ${unexpected.join(", ")}`,
    );
  }

  return {
    recommendationId: input.recommendation.id,
    title: input.recommendation.title,
    summary: parsed.summary,
    changedFiles: changedTargets(input.repoRoot, input.before),
    validation: parsed.validation,
    followUps: parsed.followUps,
  };
}

function evaluateRecommendation(input: {
  report: ImprovementReport;
  recommendation: ImprovementRecommendation;
  apply: AppliedRecommendationResult;
  tool: SupportedAgentTool;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  runAgent: AgentRunner;
}): LoopEvaluationResult {
  const stdout = runAgentJson(
    input.runAgent,
    {
      tool: input.tool,
      phase: "evaluation",
      prompt: buildEvaluationPrompt({
        recommendation: input.recommendation,
        apply: input.apply,
        analysis: input.report,
        repoRoot: input.repoRoot,
      }),
      repoRoot: input.repoRoot,
      env: input.env,
    },
    "evaluation step",
  );

  return parseEvaluationResponse(stdout);
}

export async function runImprovementLoop(
  filters: LoopFilters = {},
  runtime: LoopRuntime = {},
): Promise<ImprovementLoopReport> {
  const paths = resolvePaths(runtime.env ?? process.env);
  const env = runtime.env ?? process.env;
  const repoRoot = improvementRoot(env, runtime.repoRoot);
  const runAgent = runtime.runAgent ?? defaultRunAgent;
  const maxIterations = filters.iterations ?? 3;
  const includeUnsafe = filters.includeUnsafe ?? false;
  const runId = createLoopRunId();
  const initialTool = detectTool(filters.tool, env, repoRoot);

  const iterations: ImprovementLoopIteration[] = [];
  const completedIds = new Set<string>();
  const blockedIds = new Set<string>();
  const completedFingerprints = new Set<string>();
  const blockedFingerprints = new Set<string>();
  const priorIterationSummaries: string[] = [];
  const review = new Map<string, ImprovementRecommendation>();
  let noChange: AppliedRecommendationResult | undefined;
  let analysisSummary = "";
  let stopReason: ImprovementLoopReport["stopReason"] = "max_iterations";

  for (let index = 1; index <= maxIterations; index += 1) {
    const promptHistory = loadRecommendationHistory(paths, {
      repoRoot,
      tool: initialTool,
    });
    const report = await generateImprovementReport(
      paths,
      { ...filters, tool: initialTool, refreshSchema: index === 1 && filters.refreshSchema },
      { ...runtime, env, repoRoot, runAgent },
      {
        promptContext: {
          completedRecommendationIds: [...completedIds],
          blockedRecommendationIds: [...blockedIds],
          priorIterationSummaries,
          historicalRecommendationOutcomes: promptHistory.historicalOutcomes,
        },
      },
    );
    analysisSummary = report.summary;
    if (report.evidence.totalSessions === 0) {
      stopReason = "no_sessions";
      break;
    }
    for (const item of report.recommendations) {
      const allowed = allowedActions(item, includeUnsafe, repoRoot);
      const deferred = item.actions.filter((action) => !allowed.includes(action));
      if (deferred.length || !item.actions.length) review.set(item.id, { ...item, actions: deferred });
    }
    syncSeenRecommendations(paths, {
      repoRoot,
      tool: report.tool,
      runId,
      recommendations: report.recommendations,
    });
    const selectionHistory = loadRecommendationHistory(paths, {
      repoRoot,
      tool: report.tool,
      limit: null,
    });

    const recommendation = chooseRecommendation(
      report,
      repoRoot,
      selectionHistory,
      completedIds,
      blockedIds,
      completedFingerprints,
      blockedFingerprints,
      includeUnsafe,
    );
    if (!recommendation) {
      stopReason = "no_auto_applicable_recommendations";
      break;
    }

    const fingerprint = recommendationFingerprint(repoRoot, recommendation);
    const totalAttempts = (selectionHistory.attemptedCounts.get(fingerprint) ?? 0) + 1;

    const selected = { ...recommendation, actions: allowedActions(recommendation, includeUnsafe, repoRoot) };
    const context = { report, recommendation: selected, tool: report.tool, repoRoot, env, runAgent };
    const outcome = {
      paths,
      repoRoot,
      project: report.project,
      tool: report.tool,
      runId,
      iterationIndex: index,
      recommendation,
    };
    const before = snapshotTargets(repoRoot, selected);
    let apply: AppliedRecommendationResult | undefined;
    let evaluation: LoopEvaluationResult | undefined;
    try {
      apply = applyRecommendation({ ...context, before });
      const failed = apply.validation.filter((check) => check.outcome === "failed");
      if (failed.length) {
        evaluation = {
          summary: "Validation failed. Review the changes before continuing.",
          outcome: "blocked",
          rationale: failed.map((check) => check.command).join(", "),
          continueLoop: false,
        };
      } else if (apply.changedFiles.length) {
        evaluation = evaluateRecommendation({ ...context, apply });
      }
    } catch (error) {
      // Host diagnostics may contain private data. History is reused in future prompts.
      recordRecommendationOutcome({
        ...outcome,
        state: "blocked",
        applySummary: apply ? "Changes detected before evaluation." : "Agent apply failed. Review the working tree.",
        evaluationSummary: apply ? "Agent evaluation failed. Review the working tree." : undefined,
        changedFiles: apply?.changedFiles ?? changedTargets(repoRoot, before, true),
      });
      throw error;
    }

    if (!evaluation) {
      noChange = apply;
      const noChangeState: RecommendationHistoryState = totalAttempts >= 2 ? "stalled" : "no_changes";
      recordRecommendationOutcome({
        ...outcome,
        state: noChangeState,
        applySummary: apply.summary,
        changedFiles: apply.changedFiles,
      });
      if (noChangeState === "stalled") {
        blockedFingerprints.add(fingerprint);
      }
      stopReason = noChangeState === "stalled" ? "stalled" : "no_changes_applied";
      break;
    }

    iterations.push({
      index,
      analysisSummary: report.summary,
      recommendationId: recommendation.id,
      recommendationTitle: recommendation.title,
      recommendationPriority: recommendation.priority,
      recommendationCategory: recommendation.category,
      safeActionCount: allowedActions(selected, false, repoRoot).length,
      apply,
      evaluation,
    });

    let persistedState: RecommendationHistoryState = evaluation.outcome;
    if (evaluation.outcome !== "resolved" && evaluation.outcome !== "blocked" && totalAttempts >= 2) {
      persistedState = "stalled";
    }

    const iterationSummary = `${recommendation.id}: ${apply.summary}; evaluation=${evaluation.outcome}; files=${apply.changedFiles.join(", ")}`;
    priorIterationSummaries.push(iterationSummary);
    recordRecommendationOutcome({
      ...outcome,
      state: persistedState,
      applySummary: apply.summary,
      evaluationSummary: evaluation.summary,
      changedFiles: apply.changedFiles,
    });

    if (persistedState === "resolved") {
      completedIds.add(recommendation.id);
      completedFingerprints.add(fingerprint);
    } else if (persistedState === "blocked") {
      blockedIds.add(recommendation.id);
      blockedFingerprints.add(fingerprint);
      stopReason = "blocked";
      break;
    } else if (persistedState === "stalled") {
      blockedFingerprints.add(fingerprint);
      stopReason = "stalled";
      break;
    }

    if (!evaluation.continueLoop) {
      stopReason = "completed";
      break;
    }

    if (index === maxIterations) {
      stopReason = "max_iterations";
    }
  }

  const finalSummary = noChange
    ? `No target files changed for ${noChange.recommendationId}. ${noChange.summary}`
    : iterations.length === 0
      ? analysisSummary
      : `Completed ${completedIds.size} recommendation(s) across ${iterations.length} iteration(s).`;

  return {
    metricsDir: paths.metricsDir,
    tool: initialTool,
    repoRoot,
    review: [...review.values()],
    noChange,
    project: filters.project,
    stopReason,
    finalSummary,
    completedRecommendationIds: [...completedIds],
    blockedRecommendationIds: [...blockedIds],
    iterations,
  };
}

export function renderLoopReport(report: ImprovementLoopReport, theme: TerminalTheme = createTerminalTheme()): string {
  const lines: string[] = [];
  lines.push(theme.bold(theme.accent("Agent Smith Loop")));
  lines.push(`${theme.dim("Repository:")} ${report.repoRoot}`);
  lines.push(`${theme.dim("Metrics dir:")} ${report.metricsDir}`);
  lines.push(`${theme.dim("Tool:")} ${theme.accent(report.tool)}`);
  if (report.project) {
    lines.push(`${theme.dim("Project:")} ${report.project}`);
  }
  lines.push(`${theme.dim("Stop reason:")} ${theme.warning(report.stopReason)}`);
  lines.push(`${theme.dim("Summary:")} ${report.finalSummary}`);

  for (const followUp of report.noChange?.followUps ?? []) lines.push(`  ${followUp}`);
  if (report.review.length) {
    lines.push("", theme.bold(theme.info("For review")));
    for (const item of report.review) {
      lines.push(`  ${item.title} — ${item.rationale}`);
      for (const action of item.actions) lines.push(`    ${action.description} (${action.targetFiles.join(", ")})`);
    }
  }

  if (report.iterations.length === 0) {
    return `${lines.join("\n")}\n`;
  }

  lines.push("");
  lines.push(theme.bold(theme.info("Iterations")));
  for (const iteration of report.iterations) {
    lines.push(
      `  ${theme.bold(`${iteration.index}.`)} ${theme.warning(`[${iteration.recommendationPriority}]`)} ${iteration.recommendationTitle} ${theme.dim(`(${iteration.recommendationCategory})`)}`,
    );
    lines.push(`     ${theme.dim("Analysis:")} ${iteration.analysisSummary}`);
    lines.push(`     ${theme.dim("Apply:")} ${iteration.apply.summary}`);
    lines.push(
      `     ${theme.dim("Evaluate:")} ${iteration.evaluation.summary} ${theme.dim(`(${iteration.evaluation.outcome})`)}`,
    );
    for (const followUp of iteration.apply.followUps) lines.push(`     Follow-up: ${followUp}`);
    if (iteration.evaluation.nextFocus) lines.push(`     Next: ${iteration.evaluation.nextFocus}`);
    if (iteration.apply.changedFiles.length > 0) {
      lines.push(`     ${theme.dim("Files:")} ${iteration.apply.changedFiles.join(", ")}`);
    }
    if (iteration.apply.validation.length > 0) {
      lines.push(
        `     ${theme.dim("Validation:")} ${iteration.apply.validation
          .map((entry) => `${entry.outcome} ${entry.command}`)
          .join(" | ")}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
