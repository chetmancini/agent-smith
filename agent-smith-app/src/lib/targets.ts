import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { localTarget, type ImprovementRecommendation } from "./recommendations";

function fileDigest(root: string, file: string): string | null {
  if (!localTarget(root, file)) throw new Error(`Target is outside the allowed scope: ${file}`);
  const path = resolve(root, file);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new Error(`Target is not a regular file: ${file}`);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function snapshotTargets(
  repoRoot: string,
  recommendation: ImprovementRecommendation,
): Map<string, string | null> {
  const targets = new Set(
    recommendation.actions
      .flatMap((action) => action.targetFiles)
      .map((file) => relative(repoRoot, resolve(repoRoot, file))),
  );
  return new Map([...targets].map((file) => [file, fileDigest(repoRoot, file)]));
}

export function changedTargets(repoRoot: string, before: Map<string, string | null>, bestEffort = false): string[] {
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
