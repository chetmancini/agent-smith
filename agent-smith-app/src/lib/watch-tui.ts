import { readFileSync } from "node:fs";
import process from "node:process";

import type * as Blessed from "blessed";

import { resolvePaths, type AgentSmithPaths } from "./paths";
import { fit, pad, sparkline } from "./terminal-layout";
import {
  applyEventToWatchDashboardState,
  buildWatchDashboardSeed,
  buildWatchDashboardState,
  formatWatchDuration,
  snapshotWatchDashboard,
  watchEvents,
  type WatchDashboardSnapshot,
  type WatchOptions,
  type WatchSessionSummary,
} from "./watch";

export interface WatchExtraPaneOptions {
  filePath: string;
  label?: string;
}

type BlessedRuntimeModule = typeof Blessed & { default?: typeof Blessed };

function compactTimestamp(timestamp: string | null): string {
  if (!timestamp) {
    return "-";
  }

  return timestamp.slice(11, 19);
}

function compactSessionLabel(session: WatchSessionSummary): string {
  const friction = [
    session.failureCount > 0 ? `f${session.failureCount}` : "",
    session.denialCount > 0 ? `d${session.denialCount}` : "",
    session.testLoopCount > 0 ? `l${session.testLoopCount}` : "",
    session.compressionCount > 0 ? `c${session.compressionCount}` : "",
  ]
    .filter(Boolean)
    .join(" ");

  return friction.length > 0 ? friction : "-";
}

function formatElapsed(lastUpdatedAt: string | null): string {
  if (!lastUpdatedAt) {
    return "";
  }

  const agoSeconds = Math.max(0, Math.floor((Date.now() - new Date(lastUpdatedAt).getTime()) / 1000));
  if (agoSeconds < 60) {
    return ` (${agoSeconds}s ago)`;
  }

  const mins = Math.floor(agoSeconds / 60);
  const secs = agoSeconds % 60;
  return ` (${mins}m${secs}s ago)`;
}

function escapeBlessedTagText(value: string): string {
  return value.replace(/[{}]/g, (char) => (char === "{" ? "{open}" : "{close}"));
}

export function colorizeRecentEvent(line: string): string {
  const escapedLine = escapeBlessedTagText(line);

  if (
    line.includes("tool_failure") ||
    line.includes("command_failure") ||
    line.includes("session_error") ||
    line.includes("stop_failure")
  ) {
    return `{red-fg}${escapedLine}{/red-fg}`;
  }

  if (
    line.includes("permission_denied") ||
    line.includes("permission_auto_denied") ||
    line.includes("test_failure_loop") ||
    line.includes("context_compression")
  ) {
    return `{yellow-fg}${escapedLine}{/yellow-fg}`;
  }

  if (line.includes("session_stop") || line.includes("session_end")) {
    return `{cyan-fg}${escapedLine}{/cyan-fg}`;
  }

  if (line.includes("session_start")) {
    return `{green-fg}${escapedLine}{/green-fg}`;
  }

  return `{white-fg}${escapedLine}{/white-fg}`;
}

interface WatchFrameOptions {
  seed?: string;
  extra?: { label: string; lines: string[] };
}

// Allocate whole lines before drawing so a resize can't hide the feed or exit keys.
export function renderWatchFrame(
  snapshot: WatchDashboardSnapshot,
  cols: number,
  rows: number,
  options: WatchFrameOptions = {},
): string {
  const width = Math.max(1, cols - 1);
  const wide = width >= 72;
  const tall = rows >= 18;
  const lines: string[] = [];
  type Cell = string | [string, string];
  function line(...cells: Cell[]) {
    let remaining = width;
    let output = "";
    for (const cell of cells) {
      if (!remaining) break;
      const [text, tag] = typeof cell === "string" ? [cell, ""] : cell;
      const raw = fit(text, remaining);
      const escaped = escapeBlessedTagText(raw);
      output += tag ? `{${tag}}${escaped}{/${tag}}` : escaped;
      remaining -= Bun.stringWidth(raw);
    }
    return output;
  }
  const green = (text: string): Cell => [text, "green-fg"];
  const muted = (text: string): Cell => [text, "gray-fg"];
  const warn = (n: number): Cell => [String(n), n ? "yellow-fg" : "gray-fg"];
  const key = (text: string): Cell => [text, "inverse"];
  const rail = (n: string, title: string, right = "") => {
    const label = fit(title, width - 6);
    const length = width - 6 - Bun.stringWidth(label) - Bun.stringWidth(right);
    lines.push(line(green(`${n} ▌`), [label, "bold"], muted(` ${"━".repeat(Math.max(0, length))} ${right}`)));
  };
  const s = snapshot;
  const stamp = s.lastUpdatedAt
    ? compactTimestamp(s.lastUpdatedAt) + formatElapsed(s.lastUpdatedAt)
    : "waiting for events";
  const title = " Σ AGENT SMITH ";
  const seedWidth = width - title.length - 9 - stamp.length;
  lines.push(
    line([title, "inverse"], green(" ● LIVE  "), muted(pad(fit(options.seed ?? "", seedWidth - 1), seedWidth)), stamp),
  );
  lines.push(
    line(
      green(String(s.activeSessions)),
      " active   ",
      warn(s.attentionSessions),
      " attention   ",
      String(s.completedSessions),
      " finished   ",
      String(s.totalSessions),
      " sessions   ",
      String(s.totalEvents),
      " events",
    ),
  );
  if (tall)
    lines.push(
      line(
        warn(s.failureEvents),
        " failures  ",
        warn(s.denialEvents),
        " denials  ",
        warn(s.testLoopEvents),
        " loops  ",
        warn(s.compressionEvents),
        " compactions  ",
        String(s.clarificationEvents),
        " questions",
      ),
    );
  const rate = s.eventRateBuckets;
  const mix = s.statusBreakdown;
  const slots = 20;
  const active = Math.round((slots * mix.active) / Math.max(1, s.totalSessions));
  const done = Math.round((slots * mix.completed) / Math.max(1, s.totalSessions));
  const bar: Cell[] =
    wide && s.totalSessions
      ? [
          muted("    MIX  "),
          green("▰".repeat(active)),
          ["▰".repeat(Math.max(0, slots - active - done)), "yellow-fg"],
          ["▰".repeat(Math.min(done, slots - active)), "cyan-fg"],
        ]
      : [];
  lines.push(line(muted("EV/MIN  "), green(sparkline(rate)), `  ${rate.at(-1) ?? 0} now`, muted("  /  15m"), ...bar));
  const groupRows =
    tall && wide ? Math.min(rows >= 30 ? 4 : 2, Math.max(s.toolSummary.length, s.projectSummary.length)) : 0;
  const extraRows = options.extra
    ? Math.min(Math.max(1, Math.floor(rows / 6)), Math.max(1, options.extra.lines.length))
    : 0;
  // Three section headings and a pinned footer, plus any optional sections.
  const reserved = 4 + (groupRows ? groupRows + 1 : 0) + (extraRows ? extraRows + 1 : 0);
  const budget = Math.max(3, rows - lines.length - reserved);
  const activeRows = Math.min(Math.max(1, s.activeSessionRows.length), Math.ceil(budget / 3));
  const historyRows = Math.min(Math.max(1, s.historicalSessionRows.length), Math.floor((budget - activeRows) / 2));
  const feedRows = budget - activeRows - historyRows;
  const sessions = (list: WatchSessionSummary[], limit: number, live: boolean) => {
    rail(
      live ? "01" : "02",
      live ? "ACTIVE SESSIONS" : "HISTORY",
      wide ? (live ? "START UTC  /  LAST SIGNAL" : "DURATION  /  LAST SIGNAL") : "",
    );
    if (!list.length) lines.push(line(muted(live ? "   No active sessions" : "   No finished sessions")));
    for (const session of list.slice(0, limit)) {
      const needsAttention = session.status.includes("attention");
      const status = needsAttention ? "! " : live ? "● " : "✓ ";
      const projectWidth = wide ? Math.min(28, Math.floor(width / 5)) : 11;
      const detail = session.lastSnippet || session.stopReason || session.lastEventType || "-";
      const time = live ? compactTimestamp(session.startedAt) : formatWatchDuration(session.durationSeconds);
      lines.push(
        line(
          [status, needsAttention ? "yellow-fg" : live ? "green-fg" : "cyan-fg"],
          pad(fit(session.tool, 9), 10),
          pad(fit(session.project ?? "-", projectWidth), projectWidth + 2),
          muted(wide ? pad(fit(session.sessionId, 9), 11) : ""),
          wide ? pad(time, 10) : "",
          needsAttention ? [`${compactSessionLabel(session)}  `, "yellow-fg"] : "",
          detail,
        ),
      );
    }
  };
  sessions(s.activeSessionRows, activeRows, true);
  sessions(s.historicalSessionRows, historyRows, false);
  if (groupRows) {
    rail("03", "AGENTS  /  PROJECTS", "SESSIONS / EVENTS / ACTIVE / !");
    const half = Math.floor((width - 3) / 2);
    const group = (row: WatchDashboardSnapshot["toolSummary"][number] | undefined): Cell[] => {
      if (!row) return [" ".repeat(half)];
      const counts = `${String(row.sessions).padStart(4)} ${String(row.events).padStart(6)} ${String(row.activeSessions).padStart(4)} !${row.attentionSessions}`;
      const nameWidth = Math.max(1, half - counts.length);
      return [pad(fit(row.name, nameWidth - 1), nameWidth), [counts, row.attentionSessions ? "yellow-fg" : "cyan-fg"]];
    };
    for (let i = 0; i < groupRows; i++)
      lines.push(line(...group(s.toolSummary[i]), muted(" ┃ "), ...group(s.projectSummary[i])));
  }
  rail(groupRows ? "04" : "03", "RECENT EVENTS", "NEWEST FIRST");
  if (!s.recentEvents.length) lines.push(line(muted("   Waiting for telemetry…")));
  for (const event of s.recentEvents.slice(0, feedRows)) lines.push(colorizeRecentEvent(fit(event, width)));
  if (options.extra) {
    rail(groupRows ? "05" : "04", options.extra.label);
    for (const text of options.extra.lines.slice(-extraRows)) lines.push(line(text));
  }
  const footer = line(
    key(" Q "),
    " quit   ",
    key(" R "),
    " refresh   ",
    muted("Esc exit"),
    wide ? "     " : "",
    wide ? green("● active  ") : "",
    wide ? ["! attention  ", "yellow-fg"] : "",
    wide ? ["✓ finished", "cyan-fg"] : "",
  );
  const height = Math.max(0, rows - 1);
  return [...lines.slice(0, height), ...Array(Math.max(0, height - lines.length)).fill(""), footer].join("\n");
}

function readExtraPane(pane: WatchExtraPaneOptions) {
  const label = pane.label ?? "Agent activity";
  try {
    return { label, lines: readFileSync(pane.filePath, "utf8").split("\n").filter(Boolean).slice(-8) };
  } catch {
    return { label, lines: ["Waiting for demo activity…"] };
  }
}

export async function runWatchTui(
  paths: AgentSmithPaths = resolvePaths(),
  options: Pick<WatchOptions, "tool" | "project" | "tail" | "pollMs" | "signal"> & {
    extraPane?: WatchExtraPaneOptions;
  } = {},
): Promise<number> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    throw new Error("watch --view tui requires an interactive terminal");
  }

  const blessedModule = import.meta.require("blessed") as BlessedRuntimeModule;
  const blessed = blessedModule.default ?? blessedModule;
  const screen = blessed.screen({
    smartCSR: true,
    fullUnicode: true,
    // Blessed delays title writes for up to five seconds under tmux, even after quit.
    title: process.env.TMUX ? undefined : "Agent Smith Watch",
  });

  const frame = blessed.box({
    parent: screen,
    width: "100%",
    height: "100%",
    tags: true,
    wrap: false,
    style: { bg: "black", fg: "white" },
  });
  let { state, nextOffset, projects } = buildWatchDashboardSeed(paths, options);
  const seedNote = options.tail && options.tail > 0 ? `seed: last ${options.tail} events` : "seed: full history";
  let closed = false;
  let errored = false;
  const controller = new AbortController();
  const externalAbort = () => {
    close();
  };

  const render = () => {
    const snapshot = snapshotWatchDashboard(state, {
      activeLimit: 8,
      historyLimit: 10,
      groupLimit: 6,
    });

    frame.setContent(
      renderWatchFrame(snapshot, screen.cols, screen.rows, {
        seed: seedNote,
        extra: options.extraPane && readExtraPane(options.extraPane),
      }),
    );
    screen.render();
  };

  const tickInterval = setInterval(() => {
    if (!closed && !errored) {
      render();
    }
  }, 2000);

  const close = () => {
    if (closed) {
      return;
    }

    closed = true;
    clearInterval(tickInterval);
    controller.abort();
    screen.destroy();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      close();
      return 0;
    } else {
      options.signal.addEventListener("abort", externalAbort, { once: true });
    }
  }

  screen.key(["q", "escape", "C-c"], () => {
    close();
  });

  screen.key(["r"], () => {
    state = buildWatchDashboardState(paths, options);
    render();
  });

  screen.on("resize", () => {
    if (!errored && !closed) render();
  });

  render();

  const watchTask = (async () => {
    for await (const event of watchEvents(paths, {
      tool: options.tool,
      project: options.project,
      pollMs: options.pollMs,
      signal: controller.signal,
      startOffset: nextOffset,
      projects,
    })) {
      applyEventToWatchDashboardState(state, event);
      render();
    }
  })().catch((error: unknown) => {
    if (!closed) {
      errored = true;
      frame.setContent(
        `{bold}Watch error{/bold}\n${escapeBlessedTagText(fit(String(error), screen.cols - 1))}\nQ to quit`,
      );
      screen.render();
    }
  });

  await new Promise<void>((resolve) => {
    screen.once("destroy", () => resolve());
  });

  options.signal?.removeEventListener("abort", externalAbort);
  await watchTask;
  return 0;
}
