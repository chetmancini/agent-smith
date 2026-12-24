import { describe, expect, test } from "bun:test";

import { createEvent } from "../src/lib/events";
import { createWatchDashboardState, applyEventToWatchDashboardState, snapshotWatchDashboard } from "../src/lib/watch";
import { colorizeRecentEvent, renderWatchFrame } from "../src/lib/watch-tui";

describe("watch tui", () => {
  test("marks automatic denials and session ends like their corresponding manual events", () => {
    expect(colorizeRecentEvent("permission_auto_denied")).toBe("{yellow-fg}permission_auto_denied{/yellow-fg}");
    expect(colorizeRecentEvent("session_end")).toBe("{cyan-fg}session_end{/cyan-fg}");
  });

  test("colorizes stop failures as failures", () => {
    expect(colorizeRecentEvent("2026-04-21T12:00:00Z stop_failure command={foo}")).toBe(
      "{red-fg}2026-04-21T12:00:00Z stop_failure command={open}foo{close}{/red-fg}",
    );
  });
});

describe("watch frame", () => {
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
      const frame = renderWatchFrame(snapshot, cols, rows);
      const text = frame.replace(/\{[^}]+\}/g, "");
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
    expect(frame).toContain("{open}red-bg{close}tool_failure extra");
    expect(frame).toContain("{open}bold{close}Demo");
    expect(frame).toContain("{open}inverse{close}demo");
    expect(frame).not.toContain("\x1b");
    expect(frame.split("\n")).toHaveLength(24);
  });
});
