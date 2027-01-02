import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";

import { ensureMetricsLayout, hardenPrivateFile, type AgentSmithPaths } from "./paths";
import { blockedAlias, recommendationSql } from "./recommendation-sql";
import type { ImprovementRecommendation } from "./recommendations";
import { storageSql } from "./storage-sql";

export type RecommendationHistoryState =
  | "seen"
  | "partial"
  | "resolved"
  | "blocked"
  | "stalled"
  | "regressed"
  | "no_changes";

export interface RecommendationHistoryRow {
  fingerprint: string;
  recommendationId: string;
  title: string;
  priority: ImprovementRecommendation["priority"];
  category: ImprovementRecommendation["category"];
  totalAttempts: number;
  resolvedCount: number;
  blockedCount: number;
  stalledCount: number;
  regressionCount: number;
  lastState: RecommendationHistoryState;
  lastSummary: string | null;
  lastSeenAt: string;
}

export interface RecommendationHistoryMemory {
  byFingerprint: Map<string, RecommendationHistoryRow>;
  blockedFingerprints: Set<string>;
  historicalOutcomes: string[];
}

export interface RecordRecommendationOutcomeInput {
  paths: AgentSmithPaths;
  repoRoot: string;
  tool: string;
  runId: string;
  iterationIndex: number;
  recommendation: ImprovementRecommendation;
  state: RecommendationHistoryState;
  applySummary: string;
  evaluationSummary?: string;
  changedFiles?: string[];
  project?: string;
  reviewId?: number;
}

export function openHistoryDatabase(paths: AgentSmithPaths): Database {
  ensureMetricsLayout(paths);
  const db = new Database(paths.dbFile, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(storageSql.schema_history);

  hardenPrivateFile(paths.dbFile);
  return db;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeTargetFile(repoRoot: string, filePath: string): string {
  const absolute = resolve(repoRoot, filePath);
  const repoRelative = relative(repoRoot, absolute);
  return repoRelative.startsWith("..") ? filePath.trim() : repoRelative || filePath.trim();
}

function recommendationShape(repoRoot: string, recommendation: ImprovementRecommendation) {
  const actionSignature = recommendation.actions.map((action) => ({
    type: action.type,
    safeToAutoApply: action.safeToAutoApply,
    targetFiles: [...new Set(action.targetFiles.map((filePath) => normalizeTargetFile(repoRoot, filePath)))].sort(),
  }));
  actionSignature.sort((left, right) => {
    const leftKey = `${left.type}:${left.safeToAutoApply ? "1" : "0"}:${left.targetFiles.join("\0")}`;
    const rightKey = `${right.type}:${right.safeToAutoApply ? "1" : "0"}:${right.targetFiles.join("\0")}`;
    return leftKey.localeCompare(rightKey);
  });

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        id: normalizeText(recommendation.id),
        category: recommendation.category,
        actionSignature,
      }),
    )
    .digest("hex")
    .slice(0, 16);

  const normalizedTargetFiles = [...new Set(actionSignature.flatMap((action) => action.targetFiles))].sort();
  return { normalizedTargetFiles, fingerprint };
}

function ensureHistoryRow(
  db: Database,
  {
    repoRoot,
    tool,
    runId,
    recommendation,
  }: Pick<RecordRecommendationOutcomeInput, "repoRoot" | "tool" | "runId" | "recommendation">,
): string {
  const { normalizedTargetFiles, fingerprint } = recommendationShape(repoRoot, recommendation);
  db.query(recommendationSql.mark_recommendation).run(
    repoRoot,
    tool,
    fingerprint,
    recommendation.id,
    recommendation.title,
    recommendation.priority,
    recommendation.category,
    JSON.stringify(normalizedTargetFiles),
    recommendation.actions.length,
    runId,
  );
  return fingerprint;
}

function formatHistorySummary(row: RecommendationHistoryRow): string {
  const parts: string[] = [`[${row.lastState}] ${row.recommendationId}: ${row.lastSummary?.trim() || row.title}`];
  const suffix: string[] = [];
  if (row.totalAttempts > 0) {
    suffix.push(`attempts=${row.totalAttempts}`);
  }
  if (row.regressionCount > 0) {
    suffix.push(`regressions=${row.regressionCount}`);
  }
  if (suffix.length > 0) {
    parts.push(`(${suffix.join(", ")})`);
  }
  return parts.join(" ");
}

export function recommendationFingerprint(repoRoot: string, recommendation: ImprovementRecommendation): string {
  return recommendationShape(repoRoot, recommendation).fingerprint;
}

export function loadRecommendationHistory(
  paths: AgentSmithPaths,
  input: { repoRoot: string; tool: string; limit?: number | null },
): RecommendationHistoryMemory {
  const db = openHistoryDatabase(paths);
  try {
    const rows = db
      .query<RecommendationHistoryRow, [string, string, number]>(`
        SELECT fingerprint, recommendation_id AS recommendationId, title, priority, category,
          total_attempts AS totalAttempts, resolved_count AS resolvedCount, blocked_count AS blockedCount,
          stalled_count AS stalledCount, regression_count AS regressionCount, last_state AS lastState,
          last_summary AS lastSummary, last_seen_at AS lastSeenAt
        FROM recommendation_history
        WHERE repo_root=? AND tool=?
        ORDER BY COALESCE(last_attempted_at,last_seen_at) DESC LIMIT ?
      `)
      .all(input.repoRoot, input.tool, input.limit === null ? -1 : (input.limit ?? 20));

    const byFingerprint = new Map<string, RecommendationHistoryRow>();
    const blockedFingerprints = new Set<string>();

    for (const row of rows) {
      byFingerprint.set(row.fingerprint, row);
      if (row.lastState === "blocked" || row.lastState === "stalled") {
        blockedFingerprints.add(row.fingerprint);
      }
    }

    if (input.limit === null) {
      const aliases = db
        .query(`
          SELECT h.fingerprint FROM recommendation_history h
          WHERE h.repo_root=? AND h.tool=? AND ${blockedAlias}
        `)
        .all(input.repoRoot, input.tool) as { fingerprint: string }[];
      for (const alias of aliases) blockedFingerprints.add(alias.fingerprint);
    }

    return {
      byFingerprint,
      blockedFingerprints,
      historicalOutcomes: rows.map(formatHistorySummary),
    };
  } finally {
    db.close();
  }
}

export function syncSeenRecommendations(
  paths: AgentSmithPaths,
  input: {
    repoRoot: string;
    tool: string;
    runId: string;
    recommendations: ImprovementRecommendation[];
  },
) {
  const eligible = new Map<ImprovementRecommendation, { fingerprint: string; totalAttempts: number }>();
  if (!input.recommendations.length) return eligible;
  const db = openHistoryDatabase(paths);
  try {
    const transaction = db.transaction(() => {
      const query = db.query<{ total_attempts: number }, [string, string, string]>(
        recommendationSql.eligible_recommendation,
      );
      for (const recommendation of input.recommendations) {
        const fingerprint = ensureHistoryRow(db, { ...input, recommendation });
        const row = query.get(input.repoRoot, input.tool, fingerprint);
        if (row) eligible.set(recommendation, { fingerprint, totalAttempts: row.total_attempts + 1 });
      }
    });
    transaction.immediate();
    hardenPrivateFile(paths.dbFile);
    return eligible;
  } finally {
    db.close();
  }
}

export function recordRecommendationOutcome(input: RecordRecommendationOutcomeInput): void {
  const db = openHistoryDatabase(input.paths);
  try {
    const transaction = db.transaction(() => {
      const fingerprint = ensureHistoryRow(db, input);
      const summary = input.evaluationSummary?.trim() || input.applySummary.trim();

      const attempt = db
        .query(recommendationSql.record_attempt)
        .run(
          input.repoRoot,
          input.tool,
          fingerprint,
          input.runId,
          input.iterationIndex,
          input.state,
          input.recommendation.id,
          input.recommendation.title,
          input.applySummary,
          input.evaluationSummary ?? null,
          JSON.stringify(input.changedFiles ?? []),
        );

      if (input.reviewId !== undefined) {
        const update = db
          .query(`UPDATE review_queue SET status = ?
          WHERE id = ? AND repo_root = ? AND tool = ? AND status = 'applying'`)
          .run(input.state, input.reviewId, input.repoRoot, input.tool);
        if (!update.changes) throw new Error("Review is no longer in progress");
        db.query("DELETE FROM review_claims WHERE review_id=?").run(input.reviewId);
      }
      if (input.recommendation.signal && input.changedFiles?.length) {
        db.query("INSERT INTO recommendation_signals (attempt_id, signal, project) VALUES (?, ?, ?)").run(
          attempt.lastInsertRowid,
          input.recommendation.signal,
          input.project ?? null,
        );
      }

      db.query(recommendationSql.update_outcome).run(input.state, summary, input.repoRoot, input.tool, fingerprint);
    });
    transaction.immediate();
    hardenPrivateFile(input.paths.dbFile);
  } finally {
    db.close();
  }
}
