import { describe, expect, test } from "bun:test";

import { createEvent } from "../src/lib/events";
import { createWatchDashboardState, applyEventToWatchDashboardState, snapshotWatchDashboard } from "../src/lib/watch";
import { renderWatchFrame } from "../src/lib/watch-tui";

describe("watch frame", () => {
  test("colors denials, session ends and failures while keeping literal braces", () => {
    const snapshot = snapshotWatchDashboard(createWatchDashboardState());
    snapshot.recentEvents = ["permission_auto_denied", "session_end", "stop_failure command={foo}"];
    const frame = renderWatchFrame(snapshot, 80, 24, { color: true });
    expect(frame).toContain("\x1b[33mpermission_auto_denied\x1b[0m");
    expect(frame).toContain("\x1b[36msession_end\x1b[0m");
    expect(frame).toContain("\x1b[31mstop_failure command={foo}\x1b[0m");
    expect(Bun.stripANSI(frame)).toBe(renderWatchFrame(snapshot, 80, 24));
  });

  test("keeps active sessions, history, recent events and shortcut keys visible after a resize", () => {
    const state = createWatchDashboardState();
    for (let i = 0; i < 24; i++) {
      const details = { tool: "claude", sessionId: `session-${i}`, metadata: { cwd: "/tmp/デモ-project" } };
      applyEventToWatchDashboardState(state, createEvent({ ...details, eventType: "session_start" }));
      applyEventToWatchDashboardState(
        state,
        createEvent({ ...details, eventType: i % 2 ? "tool_failure" : "session_end" }),
      );
    }
    const snapshot = snapshotWatchDashboard(state);
    for (const [cols, rows] of [
      [48, 14],
      [80, 24],
      [120, 40],
    ]) {
      const frame = renderWatchFrame(snapshot, cols, rows, { color: true });
      const text = Bun.stripANSI(frame);
      const lines = text.split("\n");
      expect(lines).toHaveLength(rows);
      expect(lines.every((line) => Bun.stringWidth(line) < cols)).toBe(true);
      expect(text).toContain("12 attention");
      expect(text).toContain("ACTIVE SESSIONS");
      expect(text).toContain("HISTORY");
      expect(text).toContain("RECENT EVENTS");
      expect(lines.at(-1)).toMatch(/Q .*quit.*R .*refresh/);
    }
  });
  test("renders the empty state and treats demo and event contents as text", () => {
    const snapshot = snapshotWatchDashboard(createWatchDashboardState());
    expect(renderWatchFrame(snapshot, 80, 24)).toContain("Waiting for telemetry");
    snapshot.recentEvents = ["{red-bg}tool_failure\nextra"];
    const frame = renderWatchFrame(snapshot, 80, 24, {
      extra: { label: "{bold}Demo", lines: ["\x1b[2J{inverse}demo"] },
    });
    expect(frame).toContain("{red-bg}tool_failure extra");
    expect(frame).toContain("{bold}Demo");
    expect(frame).toContain("{inverse}demo");
    expect(frame).not.toContain("\x1b");
    expect(frame.split("\n")).toHaveLength(24);
  });
});
