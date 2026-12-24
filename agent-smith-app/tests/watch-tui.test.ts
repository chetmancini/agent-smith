import { describe, expect, test } from "bun:test";

import { colorizeRecentEvent } from "../src/lib/watch-tui";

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
