import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, MiB } from "./fixture";

const runs = 5;
const readers = ["whole", "collect", "stream", "blood"];

const { block, eventsPerMiB } = fixture();
const dir = mkdtempSync(join(tmpdir(), "smith-bench-"));
const file = join(dir, "events.jsonl");

function sample(reader: string, size: number, tail: number) {
  const command =
    reader === "blood"
      ? [join(import.meta.dir, "telemetry")]
      : [process.execPath, join(import.meta.dir, "reader.ts"), reader];
  const start = performance.now();
  const child = Bun.spawnSync([...command, file, String((size - tail) * MiB)]);
  const ms = performance.now() - start;
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert.deepEqual(JSON.parse(child.stdout.toString()), {
    count: tail * eventsPerMiB,
    skippedLines: tail,
    nextOffset: size * MiB,
  });
  const rss = child.resourceUsage.maxRSS / MiB;
  assert(rss > 0);
  return { reader, ms, rss };
}

function median(samples: number[]) {
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(2);
}

try {
  console.error(`${eventsPerMiB} events per MiB`);
  let written = 0;
  console.log("file_MiB,tail_MiB,reader,median_ms,median_peak_RSS_MiB");
  for (const size of [128, 512]) {
    while (written < size) {
      appendFileSync(file, block);
      written++;
    }
    for (const tail of [0, 8, size]) {
      const samples = [];
      for (let round = 0; round <= runs; round++) {
        for (let i = 0; i < readers.length; i++) {
          const result = sample(readers[(round + i) % readers.length], size, tail);
          if (round > 0) samples.push(result);
        }
      }
      for (const reader of readers) {
        const results = samples.filter((s) => s.reader === reader);
        console.log(
          [size, tail, reader, median(results.map((s) => s.ms)), median(results.map((s) => s.rss))].join(","),
        );
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
