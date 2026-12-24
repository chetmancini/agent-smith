import { fit, pad, sparkline } from "../terminal-layout";
import type { TerminalTheme } from "../terminal-theme";
import type { Summary, Snapshot } from "./model";

export function renderTerminal(data: Snapshot, model: Summary, theme: TerminalTheme, width = 88): string {
  const { accent, bold, dim, success, warning, info } = theme;
  const size = Math.max(32, Math.min(width, 96));
  const count = (n: number) => n.toLocaleString("en-US");
  const rate = (n: number, total: number) => (total ? `${Number(((n * 100) / total).toFixed(1))}%` : "—");
  const rule = dim("─".repeat(size));
  let number = 0;
  const section = (title: string) => {
    const label = fit(title, size - 5);
    return (
      success(`${String(++number).padStart(2, "0")} ▌`) +
      bold(label) +
      dim(` ${"─".repeat(Math.max(0, size - 5 - Bun.stringWidth(label)))}`)
    );
  };
  const period = model.from && `${model.from} → ${model.end} UTC`;
  const scope = [data.scope.tool, data.scope.project, period].filter(Boolean).join("  ·  ");
  const lines = [`${bold(success("Σ  AGENT SMITH"))}  ${bold("Activity report")}`, dim(fit(scope, size)), rule];
  if (!model.end)
    return [...lines, "No activity or fixes in this scope.", "Check filters or run agent-smith doctor.", ""].join("\n");
  const statistics = [
    ["Sessions", count(model.sessions.length), success],
    ["Tool calls", model.callsAvailable ? count(model.calls) : "—", accent],
    ["With issues", `${count(model.affected)} (${rate(model.affected, model.sessions.length)})`, warning],
    ["Fixes resolved", model.fixes.length ? `${model.resolved} of ${model.fixes.length}` : "—", info],
  ] as const;
  if (size >= 72) {
    const col = Math.floor(size / 4);
    const labels = statistics.map(([label]) => pad(label, col)).join("");
    const values = statistics.map(([, value, color]) => bold(color(pad(value, col)))).join("");
    lines.push(dim(labels.trimEnd()), values.trimEnd());
  } else for (const [label, value, color] of statistics) lines.push(pad(label, 16) + color(value));
  lines.push("", section(`Activity  ·  ${model.step === 1 ? "daily" : `${model.step}-day periods`}`));
  for (const [label, metric, color] of [
    ["Sessions", "sessions", success],
    ["Calls", "calls", accent],
    ["Issues", "issues", warning],
  ] as const) {
    if (metric === "calls" && !model.callsAvailable) continue;
    const counts = model.buckets.map((point) => point[metric]);
    const peak = count(Math.max(0, ...counts));
    const width = size - 17 - peak.length;
    const trace = sparkline(counts).slice(-width);
    lines.push(pad(label, 11) + color(pad(trace, width)) + dim(" max  ") + color(peak));
  }
  lines.push(
    "",
    section("Agents"),
    dim(size >= 50 ? "                  Sessions     Calls    Issues" : "Sessions / Calls / Issues"),
  );
  for (const agent of model.agents) {
    const calls = agent.callsAvailable ? count(agent.calls) : "—";
    const values = [count(agent.sessions), calls, count(agent.issues)].map((v) => v.padStart(10)).join("");
    lines.push(
      size >= 50
        ? pad(fit(agent.name, 16), 16) +
            values +
            (size >= 64
              ? `  ${success("▰".repeat(Math.ceil(((size - 48) * agent.sessions) / model.sessions.length)))}`
              : "")
        : `${fit(agent.name, 15)}  ${agent.sessions} / ${calls} / ${agent.issues}`,
    );
  }
  if (model.agents.length) {
    lines.push(
      "",
      section("Telemetry coverage"),
      dim("0 None recorded  — Not collected"),
      dim("† Limited   ? Unknown   * Extra"),
    );
    const hosts = model.agents.map((agent) => agent.name);
    const col = 10;
    const perGroup = Math.max(1, Math.floor((size - 20) / col));
    for (let start = 0; start < hosts.length; start += perGroup) {
      const group = hosts.slice(start, start + perGroup);
      lines.push(dim(pad("Events", 20) + group.map((tool) => fit(tool, col).padStart(col)).join("")));
      for (const row of model.coverage) {
        const values = group.map((tool) => {
          const cell = row.hosts.find((h) => h.tool === tool);
          if (!cell || cell.count === null) return (cell?.support === "unknown" ? "?" : "—").padStart(col);
          const mark = cell.support === "limited" ? "†" : cell.support === "supported" ? "" : "*";
          return (count(cell.count) + mark).padStart(col);
        });
        lines.push(pad(row.label, 20) + values.join(""));
      }
    }
    if (
      model.coverage.some((row) =>
        row.hosts.some((h) => h.count && (h.support === "unknown" || h.support === "unavailable")),
      )
    ) {
      lines.push(dim("* Outside default coverage"));
    }
    if (hosts.length === 1) {
      for (const row of model.coverage) {
        const note = row.hosts.find((h) => h.tool === hosts[0])?.note;
        if (note) lines.push(dim(fit(`† ${row.label} · ${note}`, size)));
      }
    }
  }
  const breakdown = (title: string, rows: [string, number][], color: typeof accent) => {
    lines.push("", section(title));
    const peak = Math.max(1, ...rows.map(([, n]) => n));
    const bar = Math.min(32, size - 30);
    for (const [name, n] of rows.slice(0, 5))
      lines.push(
        pad(fit(name, 21), 22) +
          color("▰".repeat(Math.ceil((bar * n) / peak))) +
          dim("·".repeat(bar - Math.ceil((bar * n) / peak))) +
          count(n).padStart(8),
      );
    if (!rows.length) lines.push(dim("None recorded"));
  };
  breakdown(
    "Projects by sessions",
    model.projects.map((p) => [p.name ?? "Unassigned", p.sessions]),
    accent,
  );
  breakdown(`Issues  ·  ${count(model.issues.length)}`, model.kinds, warning);
  const top = model.mostAffected;
  if (top)
    lines.push(
      fit(
        `Most affected · ${top.name} · ${top.affected} of ${top.sessions} sessions (${rate(top.affected, top.sessions)})`,
        size,
      ),
    );
  if (model.issues[0]) {
    const issue = model.issues[0];
    lines.push(fit(`Latest · ${issue.tool} / ${issue.project ?? "Unassigned"} · ${issue.operation}`, size));
    if (issue.detail) lines.push(dim(fit(issue.detail, size)));
  }
  lines.push("", section("Recent fixes"));
  for (const fix of model.fixes.slice(0, 5)) {
    const tone = fix.state === "resolved" ? success : warning;
    lines.push(tone(pad(fit(fix.state, 12), 13)) + fit(`${fix.project} · ${fix.title}`, size - 13));
    const m = fix.measurement;
    if (m && (m.status === "unavailable" || m.status === "unknown")) {
      lines.push(
        dim(fit(`  ${m.label} · ${m.status === "unknown" ? "Unknown support" : "Not collected by default"}`, size)),
      );
    } else if (m) {
      const sample = (side: typeof m.before) =>
        `${side.affected}/${side.sessions} (${rate(side.affected, side.sessions)})`;
      lines.push(fit(`  ${m.label} · ${m.status.replace("_", " ")}`, size));
      lines.push(dim(`  Before ${sample(m.before)}`), dim(`  After  ${sample(m.after)}`));
    } else if (fix.files) lines.push(dim("  No tracked signal"));
    if (fix.detail) lines.push(dim(fit(fix.detail, size)));
  }
  if (!model.fixes.length) lines.push(dim("No loop attempts recorded."));
  if (model.usage.sessions) {
    const usage = model.usage;
    lines.push(
      "",
      section(`Recorded usage · ${usage.sessions} of ${model.sessions.length} sessions`),
      fit(
        `${count(usage.input)} input tokens · ${count(usage.output)} output tokens · $${usage.cost.toFixed(2)} estimated`,
        size,
      ),
    );
  }
  const recorded = (key: Summary["coverage"][number]["key"]) => {
    const total = model.coverage.find((row) => row.key === key)?.total;
    return total == null ? "—" : count(total);
  };
  lines.push(
    rule,
    dim(
      fit(
        `${count(model.events)} events · ${recorded("subagent_start")} subagents · ${recorded("clarifying_question")} questions · ${recorded("context_compression")} compactions`,
        size,
      ),
    ),
    "",
  );
  return lines.join("\n");
}
