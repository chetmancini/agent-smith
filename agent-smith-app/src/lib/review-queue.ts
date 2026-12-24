import { hostname } from "node:os";
import type { SupportedAgentTool } from "./agent-hosts";
import type { AgentSmithPaths } from "./paths";
import { openHistoryDatabase } from "./recommendation-history";
import { localTarget, type ImprovementAction, type ImprovementRecommendation } from "./recommendations";
import { snapshotTargets } from "./targets";

interface ReviewRow {
  id: number;
  tool: SupportedAgentTool;
  project: string;
  recommendation_id: string;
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

function proposalKey(proposal: ImprovementRecommendation, targets: string | null) {
  // The model can rename or reclassify the same action between analyses.
  const action = proposal.actions[0];
  if (!action) return JSON.stringify(["manual", proposal.id]);
  const files = targets ? (JSON.parse(targets) as [string, string | null][]) : null;
  return JSON.stringify([
    action.type,
    action.description,
    files ? files.sort(([a], [b]) => a.localeCompare(b)) : [...action.targetFiles].sort(),
  ]);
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
        const scope = [root, tool, project ?? ""];
        const current = db
          .query<ReviewRow, string[]>(`SELECT * FROM review_queue
          WHERE repo_root=? AND tool=? AND project=? AND superseded=0 ORDER BY id`)
          .all(...scope);
        const byAction = new Map<string, ReviewRow>();
        for (const row of current) {
          if (!expired(row)) byAction.set(proposalKey(JSON.parse(row.proposal), row.targets), row);
        }
        const retained = new Set<number>();
        const seen = new Set<string>();
        const analyzed = new Set(proposals.map(({ item }) => item.id));
        for (const { item, deferred } of proposals) {
          const actions: ImprovementAction[] = [];
          const reviewIds: number[] = [];
          const candidates = item.actions.length ? deferred : [null];
          for (const action of candidates) {
            const proposal = { ...item, actions: action ? [action] : [] };
            const targets = encode(snapshot(root, proposal));
            const key = proposalKey(proposal, targets);
            if (seen.has(key)) continue;
            seen.add(key);
            const match = byAction.get(key);
            if (match) {
              retained.add(match.id);
              // Keep the original proposal immutable, but follow the latest ID for supersession.
              if (match.recommendation_id !== item.id) {
                db.query("UPDATE review_queue SET recommendation_id=? WHERE id=?").run(item.id, match.id);
              }
              if (match.status !== "pending") continue;
              reviewIds.push(match.id);
            } else {
              const created = db
                .query(`INSERT INTO review_queue
              (repo_root,tool,project,recommendation_id,proposal,targets,created_at)
              VALUES (?,?,?,?,?,?,?)`)
                .run(...scope, item.id, JSON.stringify(proposal), targets, new Date().toISOString());
              reviewIds.push(Number(created.lastInsertRowid));
            }
            if (action) actions.push(action);
          }
          if (reviewIds.length) result.push({ ...item, actions, reviewIds });
        }
        // Reconcile the whole analysis before retiring older versions. A later
        // recommendation may still carry the same action under a different ID.
        for (const row of current) {
          if (analyzed.has(row.recommendation_id) && !retained.has(row.id)) {
            db.query("UPDATE review_queue SET superseded=1 WHERE id=?").run(row.id);
          }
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

function verifyAbandoned(owner: { hostname: string; pid: number } | null) {
  if (!owner || owner.hostname !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw new Error("Cannot verify the original approval process on this machine");
  }
  try {
    // Signal zero checks liveness without interrupting a running approval.
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw new Error("Cannot verify whether the approval process has exited", { cause: error });
  }
  throw new Error(`Approval process ${owner.pid} is still running`);
}

export function reviewAction(
  paths: AgentSmithPaths,
  root: string,
  id: number,
  tool: SupportedAgentTool | undefined,
  action: "show" | "dismiss" | "reopen" | "approve" | "recover",
  inspected = false,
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
        if (action === "recover") {
          if (row.status !== "applying") throw new Error(`Cannot recover review #${id} while ${row.status}`);
          if (!inspected)
            throw new Error("Confirm the host has stopped and inspect the working tree before using --inspected");
          const owner = db
            .query<{ hostname: string; pid: number }, [number]>(
              "SELECT hostname, pid FROM review_claims WHERE review_id=?",
            )
            .get(id);
          verifyAbandoned(owner);
          db.query("DELETE FROM review_claims WHERE review_id=?").run(id);
          db.query("UPDATE review_queue SET status='blocked' WHERE id=?").run(id);
          return inspect(root, { ...row, status: "blocked" });
        }
        const canReopen = ["dismissed", "blocked", "no_changes"].includes(row.status);
        if (action === "reopen" ? !canReopen : row.status !== "pending") {
          throw new Error(`Cannot ${action} review #${id} while ${row.status}`);
        }
        const update = (status: string) => db.query("UPDATE review_queue SET status=? WHERE id=?").run(status, id);
        if (action === "approve") {
          const result = inspect(root, row);
          if (result.item.reason || !result.before)
            throw new Error(`Cannot approve #${id}. ${result.item.reason}. Run loop for a fresh proposal.`);
          db.query("INSERT INTO review_claims (review_id, hostname, pid) VALUES (?, ?, ?)").run(
            id,
            hostname(),
            process.pid,
          );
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
