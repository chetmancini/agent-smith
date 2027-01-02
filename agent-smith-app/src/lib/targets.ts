import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { ImprovementRecommendation } from "./recommendations";

// Reject symlink traversal, including a symlink in a parent of a proposed new file.
function inspectTarget(root: string, file: string) {
  if (!file.trim() || file.startsWith("~") || file.split(sep).includes("..") || file.includes("\0")) return null;
  const absolute = resolve(root, file);
  const path = relative(root, absolute);
  if (!path || path.startsWith(`..${sep}`) || path === "..") return null;
  let current = root;
  for (const part of path.split(sep)) {
    if (part === ".git") return null;
    current = resolve(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) return null;
    if (current === absolute) return info?.isDirectory() ? null : { path, absolute, info };
  }
  return null;
}

export function localTarget(root: string, file: string): boolean {
  return inspectTarget(root, file) !== null;
}

function checkedTarget(root: string, file: string) {
  const target = inspectTarget(root, file);
  if (!target || target.path.startsWith("~")) throw new Error(`Target is outside the allowed scope: ${file}`);
  return target;
}

function fileDigest({ path, absolute, info }: ReturnType<typeof checkedTarget>) {
  if (!info) return null;
  if (!info.isFile()) throw new Error(`Target is not a regular file: ${path}`);
  return createHash("sha256").update(readFileSync(absolute)).digest("hex");
}

export function snapshotTargets(
  repoRoot: string,
  recommendation: ImprovementRecommendation,
): Map<string, string | null> {
  const targets = new Map<string, string | null>();
  for (const action of recommendation.actions) {
    for (const file of action.targetFiles) {
      const target = checkedTarget(repoRoot, file);
      if (!targets.has(target.path)) targets.set(target.path, fileDigest(target));
    }
  }
  return targets;
}

export function changedTargets(repoRoot: string, before: Map<string, string | null>, bestEffort = false): string[] {
  const changed: string[] = [];
  for (const [file, digest] of before) {
    try {
      if (fileDigest(checkedTarget(repoRoot, file)) !== digest) changed.push(file);
    } catch (error) {
      // Never bypass target checks. On failure record only changes we can still verify.
      if (!bestEffort) throw error;
    }
  }
  return changed.sort();
}
