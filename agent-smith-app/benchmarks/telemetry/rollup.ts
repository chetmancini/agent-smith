import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../src/lib/paths";
import { rollupEvents } from "../../src/lib/rollup";
import { fixture, MiB } from "./fixture";

function measure(dir: string, added: number, total: number, eventsPerMiB: number) {
  const paths = resolvePaths({ METRICS_DIR: dir });
  const start = performance.now();
  const child = Bun.spawnSync([process.execPath, import.meta.path, "--child", dir]);
  const ms = performance.now() - start;
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert.deepEqual(JSON.parse(child.stdout.toString()), {
    ingestedEvents: added * eventsPerMiB,
    skippedLines: added,
    nextOffset: total * MiB,
  });

  const db = new Database(paths.dbFile, { readonly: true });
  try {
    for (const sql of ["count(*) FROM events", "sum(event_count) FROM sessions", "sum(count) FROM daily_rollup"]) {
      assert.deepEqual(db.query(`SELECT ${sql}`).values(), [[total * eventsPerMiB]]);
    }
    assert.deepEqual(db.query("SELECT byte_offset FROM ingestion_state").values(), [[total * MiB]]);
  } finally {
    db.close();
  }
  console.log([total, added, ms.toFixed(2), (child.resourceUsage.maxRSS / MiB).toFixed(2)].join(","));
}

if (process.argv[2] === "--child" && process.argv[3]) {
  console.log(JSON.stringify(rollupEvents(resolvePaths({ METRICS_DIR: process.argv[3] }))));
} else {
  const { block, eventsPerMiB } = fixture();
  console.log("file_MiB,added_MiB,ms,peak_RSS_MiB");
  const dir = mkdtempSync(join(tmpdir(), "smith-rollup-"));
  try {
    let total = 0;
    for (const added of [128, 8, 0]) {
      for (let i = 0; i < added; i++) appendFileSync(join(dir, "events.jsonl"), block);
      total += added;
      measure(dir, added, total, eventsPerMiB);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
