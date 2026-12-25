import assert from "node:assert/strict";

export const MiB = 1024 * 1024;

// Each MiB ends in one malformed and one blank line. Every workload starts at a record boundary.
export function fixture() {
  const lines: string[] = [];
  let remaining = MiB;
  for (let i = 0; ; i++) {
    const row = {
      ts: new Date(1780000000000 + i * 1000).toISOString(),
      tool: i % 2 ? "codex" : "claude",
      session_id: `session-${Math.floor(i / 16)}`,
      event_type: i % 7 ? "tool_attempt" : "tool_failure",
      metadata: {
        cwd: i % 17 ? "/tmp/project" : "/tmp/東京",
        tool_name: "shell",
        command: `bun test tests/sample-${i}.ts`,
        duration_ms: i,
        error: i % 7 ? undefined : `exit 1: ${"test failed ".repeat(i % 40)}`,
      },
    };
    const line = `${JSON.stringify(row)}\n`;
    const bytes = Buffer.byteLength(line);
    if (bytes + 5 > remaining) break;
    lines.push(line);
    remaining -= bytes;
  }
  const block = Buffer.from(`${lines.join("")}bad\n${" ".repeat(remaining - 5)}\n`);
  assert.equal(block.length, MiB);
  return { block, eventsPerMiB: lines.length };
}
