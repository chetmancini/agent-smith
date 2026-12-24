import type { SupportedAgentTool } from "./agent-hosts";
import type { AgentSmithPaths } from "./paths";
import { openHistoryDatabase } from "./recommendation-history";
import { localTarget, type ImprovementAction, type ImprovementRecommendation } from "./recommendations";
import { snapshotTargets } from "./targets";

interface ReviewRow {
  id: number;
  tool: SupportedAgentTool;
  project: string;
  proposal: string;
  targets: string | null;
  created_at: string;
  status: string;
  superseded: number;
}

const expired = (row: ReviewRow) => Date.now() - Date.parse(row.created_at) >= 30 * 86400000;

function snapshot(root: string, proposal: ImprovementRecommendation) {
  try {
    const files = proposal.actions[0]?.targetFiles;
    if (proposal.actions.length !== 1 || !files?.length || !files.every((file) => localTarget(root, file))) return null;
    return snapshotTargets(root, proposal);
  } catch {
    // Unreadable targets can still be inspected and dismissed.
    return null;
  }
}

function encode(before: ReturnType<typeof snapshot>) {
  return before ? JSON.stringify([...before]) : null;
}

function proposalKey(proposal: ImprovementRecommendation) {
  // Evidence counts may change on every run. Keep the original review immutable.
  return JSON.stringify([proposal.category, proposal.signal, proposal.actions]);
}

export function queueDeferred(
  paths: AgentSmithPaths,
  root: string,
  tool: SupportedAgentTool,
  project: string | undefined,
  proposals: Array<{ item: ImprovementRecommendation; deferred: ImprovementAction[] }>,
) {
  const db = openHistoryDatabase(paths);
  try {
    return db
      .transaction(() => {
        const result = [];
        for (const { item, deferred } of proposals) {
          const scope = [root, tool, project ?? "", item.id];
          const current = db
            .query<ReviewRow, string[]>(`SELECT * FROM review_queue
          WHERE repo_root=? AND tool=? AND project=? AND recommendation_id=? AND superseded=0`)
            .all(...scope);
          const retained = new Set<number>();
          const actions: ImprovementAction[] = [];
          const reviewIds: number[] = [];
          const candidates = item.actions.length ? deferred : [null];
          const seen = new Set<string>();
          for (const action of candidates) {
            const proposal = { ...item, actions: action ? [action] : [] };
            const key = proposalKey(proposal);
            if (seen.has(key)) continue;
            seen.add(key);
            const targets = encode(snapshot(root, proposal));
            const match = current.find(
              (row) => proposalKey(JSON.parse(row.proposal)) === key && row.targets === targets && !expired(row),
            );
            if (match) {
              retained.add(match.id);
              if (match.status !== "pending") continue;
              reviewIds.push(match.id);
            } else {
              const created = db
                .query(`INSERT INTO review_queue
              (repo_root,tool,project,recommendation_id,proposal,targets,created_at)
              VALUES (?,?,?,?,?,?,?)`)
                .run(...scope, JSON.stringify(proposal), targets, new Date().toISOString());
              reviewIds.push(Number(created.lastInsertRowid));
            }
            if (action) actions.push(action);
          }
          for (const row of current) {
            if (!retained.has(row.id)) db.query("UPDATE review_queue SET superseded=1 WHERE id=?").run(row.id);
          }
          if (reviewIds.length) result.push({ ...item, actions, reviewIds });
        }
        return result;
      })
      .immediate();
  } finally {
    db.close();
  }
}

function inspect(root: string, row: ReviewRow) {
  const recommendation: ImprovementRecommendation = JSON.parse(row.proposal);
  const before = row.targets && row.status === "pending" ? snapshot(root, recommendation) : null;
  const reason = row.superseded
    ? "Superseded by a newer analysis"
    : expired(row)
      ? "Proposal is at least 30 days old"
      : row.targets === null
        ? "Requires manual review without eligible local targets"
        : row.status === "pending" && encode(before) !== row.targets
          ? "Targets changed or became inaccessible"
          : undefined;
  const stale = row.status === "pending" && reason && (row.targets !== null || row.superseded || expired(row));
  return {
    item: {
      id: row.id,
      tool: row.tool,
      project: row.project || undefined,
      createdAt: row.created_at,
      status: stale ? "stale" : row.status,
      reason: row.status === "pending" ? reason : undefined,
      recommendation,
    },
    before,
  };
}

export function listReviews(paths: AgentSmithPaths, root: string, tool?: SupportedAgentTool, all = false) {
  const db = openHistoryDatabase(paths);
  try {
    const rows = db
      .query<ReviewRow, [string, string | null, string | null, number]>(`SELECT * FROM review_queue
      WHERE repo_root=? AND (? IS NULL OR tool=?) AND (? OR status IN ('pending','applying')) ORDER BY id DESC`)
      .all(root, tool ?? null, tool ?? null, Number(all));
    return rows.map((row) => inspect(root, row).item);
  } finally {
    db.close();
  }
}

export function reviewAction(
  paths: AgentSmithPaths,
  root: string,
  id: number,
  tool: SupportedAgentTool | undefined,
  action: "show" | "dismiss" | "reopen" | "approve",
) {
  const db = openHistoryDatabase(paths);
  try {
    // Serialize the claim only. Never hold a database lock while a host agent runs.
    return db
      .transaction(() => {
        const row = db
          .query<ReviewRow, [string, number]>("SELECT * FROM review_queue WHERE repo_root=? AND id=?")
          .get(root, id);
        if (!row || (tool && row.tool !== tool)) throw new Error(`Review #${id} not found in this scope`);
        if (action === "show") return inspect(root, row);
        const canReopen = ["dismissed", "blocked", "no_changes"].includes(row.status);
        if (action === "reopen" ? !canReopen : row.status !== "pending") {
          throw new Error(`Cannot ${action} review #${id} while ${row.status}`);
        }
        const update = (status: string) => db.query("UPDATE review_queue SET status=? WHERE id=?").run(status, id);
        if (action === "approve") {
          const result = inspect(root, row);
          if (result.item.reason || !result.before)
            throw new Error(`Cannot approve #${id}. ${result.item.reason}. Run loop for a fresh proposal.`);
          update("applying");
          return result;
        }
        const next = action === "dismiss" ? "dismissed" : "pending";
        const result = inspect(root, { ...row, status: next });
        if (result.item.status === "stale")
          throw new Error(`Cannot reopen #${id}. ${result.item.reason}. Run loop for a fresh proposal.`);
        update(next);
        return result;
      })
      .immediate();
  } finally {
    db.close();
  }
}

export function claimReview(paths: AgentSmithPaths, root: string, id: number, tool?: SupportedAgentTool) {
  const { item, before } = reviewAction(paths, root, id, tool, "approve");
  if (!before) throw new Error("Missing target snapshot");
  return { item, before };
}
