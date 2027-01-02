import type { createHistory } from "./history";
import type { Outcome } from "./incidents";
import type { createReplay } from "./replay";
import type { Scope, Snapshot, Summary, measurementPolicy, summarize } from "./model";

// This function runs in the browser, inside the generated file. No external resources or imports.
export function mountDashboard(
  data: Snapshot,
  calculate: typeof summarize,
  replay: ReturnType<typeof createReplay>,
  names: ReadonlyMap<string, string>,
  { windowDays, minSessions }: typeof measurementPolicy,
  monitor?: HTMLElement,
  history?: ReturnType<typeof createHistory>,
) {
  const get = (id: string) => document.getElementById(id) as HTMLElement;
  const esc = (value: unknown) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  const num = (n: number) => n.toLocaleString("en-US");
  const pct = (n: number, total: number) => (total ? `${Number(((n / total) * 100).toFixed(1))}%` : "—");
  const date = (value: string, year = false) =>
    new Date(value).toLocaleDateString("en-US", {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: year ? "numeric" : undefined,
    });
  const time = (value: string) => `${date(value)} · ${value.slice(11, 16)}`;
  const paths: Record<string, string> = {
    Coverage: "M3 4h18v16H3zM3 10h18M3 15h18M10 4v16M16 4v16",
    Overview: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    Sessions: "M3 6h18M3 12h18M3 18h18",
    Issues: "M12 3 1.8 21h20.4zM12 9v5m0 3v.2",
    Fixes: "M22 11a10 10 0 1 1-6-8M8 11l4 4 9-11",
    calls: "M8 6 2 12l6 6m8-12 6 6-6 6M14 3l-4 18",
    activity: "M2 12h5l3-9 4 18 3-9h5",
    agents: "M4 7h16v13H4zM12 7V3H9M2 12v4m20-4v4M9 12v3m6-3v3",
    folder: "M2 5h8l2 3h10v12H2z",
    down: "M6 9l6 6 6-6",
    right: "M5 12h14m-6-6 6 6-6 6",
    print: "M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6zm11-3h1",
  };
  const icon = (name: string, size = 16) =>
    `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[name]}"/></svg>`;
  const colors = ["#92d8b6", "#54e5c1", "#8dc9ff", "#ffc281", "#f2e4a6", "#d5a8ff"];
  const agent = (key: string) => esc(names.get(key) ?? key);
  const project = (key: string | null) => esc(key ?? "Unassigned");
  const empty = (name: string, title: string, note: string) =>
    `<div class="empty">${icon(name, 27)}<h3>${title}</h3><p>${note}</p></div>`;
  const tabs = ["Overview", "Issues", "Fixes", "Sessions", "Coverage"];
  if (history) tabs.push("Incidents");
  let agents: string[] = [];
  let projects: string[] = [];
  let pending: Snapshot | undefined = data;
  const color = (name: string) => colors[agents.indexOf(name) % colors.length];
  const dot = (tone: string) => `<i class="dot" style="--tone:${tone}"></i>`;
  const label = (key: string) => `<span class="key">${dot(color(key))}<span class="trunc">${agent(key)}</span></span>`;
  const link = (tab: string) =>
    `<button class="link" data-tab="${tab}">View ${tab.toLowerCase()} ${icon("right", 14)}</button>`;
  let tab = "Overview",
    tool = "",
    repo = "",
    days = 0,
    page = 0,
    category = "",
    state = "",
    session = 0;
  const metrics = { sessions: "Sessions", calls: "Tool calls", issues: "Issues" };
  type Metric = keyof typeof metrics;
  let metric: Metric = "sessions";
  const size = 15;
  let printing = false;
  const range = [7, 30, 90].filter((n) => !data.scope.days || n < data.scope.days);
  function select(key: string, title: string, options: string[], current: string) {
    // Preserve a selection even if its last matching record ages out of the live window.
    const choices = current && !options.includes(current) ? [current, ...options] : options;
    return `<label class="filter"><select ${choices.length ? "" : "disabled"} aria-label="${key}" id="${key}"><option value="">${title}</option>${choices.map((value) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${key === "Agent" ? agent(value) : key === "Period" ? `Last ${value} days` : esc(value)}</option>`).join("")}</select>${icon("down", 14)}</label>`;
  }
  function spark(model: Summary, key: Metric | "resolved" | "affected") {
    const values = model.buckets.map((b) => b[key]);
    const max = Math.max(1, ...values);
    if (values.length < 2) return "";
    const width = 106 / values.length;
    return `<svg class="spark" aria-hidden="true" viewBox="0 0 106 40" preserveAspectRatio="none">${values
      .map((v, i) => {
        const h = Math.max(1, Math.round((36 * v) / max));
        return `<rect x="${i * width}" y="${39 - h}" width="${width * 0.75}" height="${h}" fill="var(--tone)" opacity="${0.3 + (0.7 * v) / max}"/>`;
      })
      .join("")}</svg>`;
  }
  function stats(m: Summary) {
    const count = m.sessions.length;
    const n = m.projects.filter((p) => p.name !== null).length;
    const callsDetail = !count
      ? "No sessions"
      : !m.callsAvailable
        ? "No call coverage"
        : !m.callHosts.length
          ? "Outside default coverage"
          : m.callHosts.length < m.agents.length
            ? `${m.callHosts.length} of ${m.agents.length} agents track calls`
            : "Selected tools only";
    const stat = (
      key: Parameters<typeof spark>[1],
      symbol: string,
      title: string,
      value: number | null,
      detail: string,
      tone: string,
    ) =>
      `<button class="stat" data-tab="${key === "affected" ? "Issues" : key === "resolved" ? "Fixes" : key === "calls" && !m.callsAvailable ? "Coverage" : "Sessions"}" style="--tone:${tone}"><span class="stat-label">${icon(symbol, 17)}${title}</span><span class="reading"><strong>${value === null ? "—" : num(value)}</strong>${value === null ? "" : spark(m, key)}</span><span class="stat-detail">${detail}</span></button>`;
    return `<section class="stats">
      ${stat("sessions", "activity", "Sessions", count, `${n} project${n === 1 ? "" : "s"} · ${m.agents.length} agent${m.agents.length === 1 ? "" : "s"}`, colors[0])}
      ${stat("calls", "calls", "Tool calls", m.callsAvailable ? m.calls : null, callsDetail, colors[1])}
      ${stat("affected", "Issues", "Sessions with issues", m.affected, count ? `${pct(m.affected, count)} of sessions` : "No sessions", colors[3])}
      ${stat("resolved", "Fixes", "Fixes resolved", m.resolved, m.fixes.length ? `${num(m.fixes.length)} attempted · ${pct(m.resolved, m.fixes.length)} resolved` : "No recorded attempts", colors[2])}
    </section>`;
  }
  // Charts share the same interaction for hover, touch and keyboard input.
  const inspectors = new Map<string, (input: HTMLInputElement, index: number) => void>();
  function bindSliders() {
    for (const [id, inspect] of inspectors) {
      const slider = content.querySelector<HTMLInputElement>(`#${id}`);
      if (!slider) continue;
      const show = () => inspect(slider, slider.valueAsNumber);
      slider.oninput = show;
      slider.onpointermove = (event) => {
        if (event.pointerType !== "mouse") return;
        const bounds = slider.getBoundingClientRect();
        const max = Number(slider.max);
        const index = Math.max(
          0,
          Math.min(max, Math.floor(((event.clientX - bounds.left) / bounds.width) * (max + 1))),
        );
        if (index === slider.valueAsNumber) return;
        slider.valueAsNumber = index;
        show();
      };
      show();
    }
  }
  function trend(m: Summary) {
    if (!m.callsAvailable && metric === "calls") metric = "sessions";
    const tone = { sessions: colors[0], calls: colors[1], issues: colors[3] }[metric];
    const values = m.buckets.map((b) => b[metric]);
    const peak = Math.max(...values);
    const factor = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, peak) / 4)));
    const tick = Math.max(1, Math.ceil(peak / (4 * factor))) * factor;
    const formatDay = (b: Summary["buckets"][number]) =>
      b.at === b.until ? date(b.at) : `${date(b.at)} – ${date(b.until)}`;
    const n = values.length;
    const x = (i: number) => ((i + 0.5) * 100) / n;
    const y = (i: number) => 100 - (values[i] * 25) / tick;
    const path = values.map((_, i) => `${i ? "L" : "M"}${x(i) * 10} ${y(i) * 2}`).join(" ");
    const ticks = Array.from(
      { length: 5 },
      (_, i) =>
        `<div class="tick" style="bottom:${i * 25}%"><span>${(i * tick).toLocaleString("en-US", { notation: "compact" })}</span></div>`,
    ).join("");
    const labels = Math.min(n, 7);
    const peakIndex = values.indexOf(peak);
    inspectors.set("cursor", (slider, index) => {
      const b = m.buckets[index];
      const plot = get("trace");
      plot.style.setProperty("--x", `${x(index)}%`);
      plot.style.setProperty("--y", `${y(index)}%`);
      plot.classList.toggle("align-end", x(index) > 55);
      plot.classList.toggle("align-bottom", y(index) < 25);
      get("pin").textContent = `${num(values[index])} · ${formatDay(b)}`;
      const details = [
        `${num(b.sessions)} sessions`,
        `${m.callsAvailable ? num(b.calls) : "—"} calls`,
        `${num(b.issues)} issues`,
        `${num(b.resolved)} resolved`,
      ];
      get("readout").innerHTML =
        `<strong>${formatDay(b)}</strong>${details.map((value) => `<span>${value}</span>`).join("")}`;
      slider.setAttribute("aria-valuetext", [formatDay(b), ...details].join(", "));
    });
    return `<section class="card trace" style="--tone:${tone}"><div class="row"><h2>Activity trace</h2>
      <div class="segment">${Object.entries(metrics)
        .filter(([key]) => key !== "calls" || m.callsAvailable)
        .map(([key, name]) => `<button data-metric="${key}" aria-pressed="${key === metric}">${name}</button>`)
        .join("")}</div></div>
      <div class="plot" id="trace">${ticks}
      ${
        n > 1
          ? `<svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id="phosphor" x2="0" y2="1"><stop stop-color="var(--tone)" stop-opacity=".42"/><stop offset="1" stop-color="var(--tone)" stop-opacity=".035"/></linearGradient></defs>
        <path d="${path} V200 H${x(0) * 10}Z" fill="url(#phosphor)"/>
        <path d="${path}" class="signal" fill="none" stroke="var(--tone)" stroke-width="2.2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      </svg>`
          : `<i class="single" style="height:${100 - y(0)}%"></i>`
      }
      ${values.map((_, i) => `<i class="point" style="left:${x(i)}%;top:${y(i)}%"></i>`).join("")}
      <div class="cross"><i></i><b id="pin"></b></div>
      <input id="cursor" aria-label="Inspect ${metrics[metric]} by period" type="range" min="0" max="${n - 1}" value="${peakIndex}">
      </div>
      <div class="axis">${Array.from({ length: labels }, (_, i) => {
        const j = Math.round((i * (n - 1)) / Math.max(1, labels - 1));
        return `<span style="left:${x(j)}%">${date(m.buckets[j].at)}</span>`;
      }).join("")}</div>
      <div class="caption" id="readout"></div>
      <div class="trace-meta"><span>${m.step === 1 ? "Daily" : `${m.step}-day`} ${metric === "sessions" ? "unique sessions" : metrics[metric].toLowerCase()}</span><span>${peak ? `Peak ${num(peak)} / ${formatDay(m.buckets[peakIndex])}` : "None recorded"}</span></div></section>`;
  }
  function distribution(m: Summary) {
    const total = m.sessions.length;
    const ticks = Array.from(
      { length: 100 },
      (_, i) =>
        `<path d="M100 3v${i % 5 === 0 ? 8 : 4}" transform="rotate(${i * 3.6} 100 100)" stroke="${i % 5 === 0 ? "#86958b" : "#445046"}"/>`,
    ).join("");
    let offset = 0;
    const arcs = m.agents
      .map((a) => {
        const part = (a.sessions / total) * 100;
        const gap = m.agents.length === 1 ? 0 : Math.min(0.7, part * 0.2);
        const arc = `<circle cx="100" cy="100" r="76" fill="none" stroke="${color(a.name)}" stroke-width="17" pathLength="100" stroke-dasharray="${part - gap} 100" stroke-dashoffset="${-offset}" transform="rotate(-90 100 100)"/>`;
        offset += part;
        return arc;
      })
      .join("");
    return `<section class="card mix"><div class="row"><h2>Agent mix</h2>${link("Coverage")}</div>${
      total
        ? `<div class="mix-body"><div class="ring">
        <svg aria-hidden="true" viewBox="0 0 200 200">${ticks}
        <circle cx="100" cy="100" r="60" fill="none" stroke="#344238"/>${arcs}
        <circle cx="100" cy="100" r="76" fill="none" stroke="var(--panel)" stroke-width="18" pathLength="100" stroke-dasharray=".17 .83" transform="rotate(-90 100 100)"/>
        </svg><div><b>${num(total)}</b><small>Sessions</small></div></div>
        <div class="roster">${m.agents.map((a) => `<button class="rank" data-agent="${esc(a.name)}" aria-pressed="${a.name === tool}" ${data.scope.tool ? "disabled" : ""}>${label(a.name)}<span>${num(a.sessions)}</span><span>${pct(a.sessions, total)}</span></button>`).join("")}</div></div>`
        : empty("agents", "No sessions", "Only fix history matches this scope.")
    }</section>`;
  }
  function table(columns: string[], rows: string) {
    return `<div class="scroll"><table><thead><tr>${columns.map((col) => `<th>${col}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  const bar = (value: number, max: number, tone: string) =>
    `<div class="bar"><i style="width:${(100 * value) / Math.max(max, 1)}%;--tone:${tone}"></i></div>`;
  function projectTable(m: Summary) {
    return `<section class="card"><div class="row"><h2>Top projects</h2>${link("Sessions")}</div>${
      m.projects.length
        ? table(
            ["Project", "Sessions", "Tool calls", "With issues"],
            m.projects
              .slice(0, 6)
              .map(
                (p) => `<tr>
      <td>${p.name ? `<button data-project="${esc(p.name)}">${icon("folder", 15)}<span class="trunc">${project(p.name)}</span></button>` : "Unassigned"}</td>
      <td>${num(p.sessions)}</td><td>${p.callsAvailable ? num(p.calls) : "—"}</td><td><span class="severity" style="--ratio:${(100 * p.affected) / p.sessions}%">${pct(p.affected, p.sessions)}</span></td></tr>`,
              )
              .join(""),
          )
        : empty("folder", "No projects", "No sessions recorded.")
    }</section>`;
  }
  function ranks(title: string, rows: [string, number][], tone: string, links = false, note = "") {
    return `<section class="card"><div class="row"><h2>${title}</h2>${links && tab === "Overview" ? link("Issues") : ""}</div>
      ${
        rows.length
          ? `<div class="log">${rows
              .slice(0, 7)
              .map(
                ([name, n]) => `<div class="rank" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto">
        ${links ? `<button class="trunc" data-kind="${esc(name)}">${esc(name)}</button>` : `<span class="trunc">${esc(name)}</span>`}
        ${bar(n, rows[0][1], tone)}<span>${num(n)}</span></div>`,
              )
              .join("")}</div>`
          : empty(links ? "Fixes" : "activity", "None recorded", "No matching events in this period.")
      }${note}</section>`;
  }
  function insight(m: Summary) {
    const top = m.mostAffected;
    if (!top?.name) return "";
    return `<div class="insight"><h3>${icon("Issues", 15)} Most affected project</h3>
      <p><strong>${project(top.name)}</strong> recorded ${num(top.issues)} issue${top.issues === 1 ? "" : "s"} across ${num(top.affected)} of ${num(top.sessions)} sessions (${pct(top.affected, top.sessions)}).</p>
      <button class="link" data-tab="Issues" data-project="${esc(top.name)}">Inspect issues ${icon("right", 14)}</button></div>`;
  }
  function measurement(fix: Summary["fixes"][number]) {
    const m = fix.measurement;
    if (!m) return fix.files ? "<p>No tracked signal</p>" : "";
    if (m.status === "unavailable" || m.status === "unknown")
      return `<p>${esc(m.label)} · ${m.status === "unknown" ? "Unknown support" : "Not collected by default"}</p>`;
    const sample = (side: typeof m.before) =>
      `${num(side.affected)}/${num(side.sessions)} (${pct(side.affected, side.sessions)})`;
    return `<p><strong>${esc(m.label)} · ${esc(m.status.replace("_", " "))}</strong><br>Before ${sample(m.before)} → After ${sample(m.after)}</p>`;
  }
  function fixRows(rows: Summary["fixes"]) {
    return rows.length
      ? `<div class="log">${rows
          .map(
            (f) => `<article class="fix"><div><h3>${esc(f.title)}</h3>
        <small>${agent(f.tool)} · ${project(f.project)} · ${time(f.at)} · ${num(f.files)} file${f.files === 1 ? "" : "s"}</small>
        ${measurement(f)}
        ${f.detail ? `<p class="detail">${esc(f.detail)}</p>` : ""}</div>
        <span class="badge" style="--tone:${f.state === "resolved" ? colors[0] : colors[3]}">${esc(f.state.replaceAll("_", " "))}</span>
      </article>`,
          )
          .join("")}</div>`
      : empty("Fixes", "No fix attempts recorded", "This view shows outcomes saved by <code>agent-smith loop</code>.");
  }
  function paginate<T>(rows: T[]) {
    const count = rows.length;
    // A live refresh can shrink the result set while the last page is open.
    page = Math.min(page, Math.max(0, Math.ceil(count / size) - 1));
    if (printing || count <= size) return { rows, pager: "" };
    const start = page * size;
    const end = Math.min(start + size, count);
    return {
      rows: rows.slice(start, end),
      pager: `<div class="row pager"><span>${num(start + 1)}–${num(end)} of ${num(count)}</span><div class="tools"><button data-page="-1" ${!page ? "disabled" : ""}>Previous</button><button data-page="1" ${end === count ? "disabled" : ""}>Next</button></div></div>`,
    };
  }
  function coverageTable(m: Summary) {
    const hosts = m.coverage[0]?.hosts ?? [];
    const active = new Set(m.agents.map((a) => a.name));
    const columns = hosts.map((h) => `<th scope="col">${label(h.tool)}</th>`).join("");
    const rows = m.coverage
      .map((row) => {
        const cells = row.hosts
          .map((h) => {
            const absent = h.support === "unknown" || h.support === "unavailable";
            const observed = absent && h.count !== null;
            const mark = observed ? "*" : h.support === "limited" ? "†" : "";
            const value =
              h.count === null
                ? !active.has(h.tool)
                  ? "n/a"
                  : h.support === "unknown"
                    ? "?"
                    : "—"
                : num(h.count) + mark;
            const hint = !active.has(h.tool)
              ? "No sessions"
              : observed
                ? "Recorded outside default coverage"
                : (h.note ??
                  (h.support === "unavailable"
                    ? "Not collected"
                    : h.support === "unknown"
                      ? "Unknown support"
                      : "Supported"));
            return `<td class="${h.count === null ? "missing" : observed ? "extra" : h.count ? "present" : ""}" title="${esc(hint)}" aria-label="${esc(value)} · ${esc(hint)}">${esc(value)}</td>`;
          })
          .join("");
        return `<tr><th scope="row">${esc(row.label)}</th>${cells}</tr>`;
      })
      .join("");
    const notes = hosts
      .map((host) => {
        const limited = m.coverage.flatMap((row) => {
          const cell = row.hosts.find((h) => h.tool === host.tool);
          return cell?.note && row.key !== "usage" ? [`${esc(row.label)} · ${esc(cell.note)}`] : [];
        });
        return limited.length ? `<div>${label(host.tool)}<p>${limited.join("<br>")}</p></div>` : "";
      })
      .join("");
    return `<section class="card coverage">
      <h2>Telemetry coverage</h2>
      <p>Compare recorded events with the hooks and plugins shipped for each agent. Local settings and older versions can change what gets recorded.</p>
      <div class="legend"><span><b>0</b> None recorded</span><span><b>—</b> Not collected</span><span><b>†</b> Limited coverage</span><span><b>?</b> Unknown support</span><span><b>*</b> Outside default coverage</span>${hosts.some((h) => !active.has(h.tool)) ? "<span><b>n/a</b> No sessions</span>" : ""}</div>
      <div class="scroll" tabindex="0" aria-label="Coverage by agent"><table><thead><tr><th scope="col">Metric</th>${columns}</tr></thead><tbody>${rows}</tbody></table></div>
      <p>Each row counts events separately. A failed command can also produce a tool failure. The issue log groups failures with the same call ID in a session and project.</p>
      ${notes ? `<div class="limits">${notes}</div>` : ""}
      ${m.coverage.find((row) => row.key === "usage")?.hosts.some((h) => h.note) ? "<p>Usage requires a compatible transcript and shell rollup.</p>" : ""}
    </section>`;
  }
  type Patterns = ReturnType<ReturnType<typeof createHistory>["patterns"]>;
  let pattern = "";
  let patternPage = 0;
  let archive: { report: Summary; data?: { rows: Outcome[]; patterns: Patterns }; error?: string } | undefined;
  let loading: AbortController | undefined;
  function elapsed(ms: number) {
    const seconds = Math.floor(ms / 1000);
    if (!seconds) return "&lt;1s";
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  }
  function failurePatterns({ ranked, affected, recurring }: Patterns, sessions: number) {
    if (!ranked.length) return "";
    const limit = 5;
    patternPage = Math.min(patternPage, Math.ceil(ranked.length / limit) - 1);
    const start = patternPage * limit;
    const groups = printing ? ranked : ranked.slice(start, start + limit);
    const pages =
      printing || ranked.length <= limit
        ? ""
        : `<div class="tools pattern-pages">
      <span>${start + 1}–${start + groups.length} of ${num(ranked.length)}</span>
      <button data-pattern-page="-1" ${!start ? "disabled" : ""} aria-label="Previous patterns">←</button>
      <button data-pattern-page="1" ${start + limit >= ranked.length ? "disabled" : ""} aria-label="Next patterns">→</button></div>`;
    return `<section class="card patterns" aria-labelledby="patterns-title">
      <div class="row"><h2 id="patterns-title" tabindex="-1">Failure patterns</h2>${pages}</div>
      <div class="pattern-summary"><span><b>${num(affected)} / ${num(sessions)}</b> sessions affected</span>
        <span><b>${num(recurring)} / ${num(ranked.length)}</b> patterns across multiple sessions</span></div>
      ${table(
        [
          "Pattern / agent / project",
          "Affected sessions",
          "Incidents",
          "Possible retries",
          "Recovered",
          "Median recovery",
        ],
        groups
          .map((g) => {
            const identity = `${agent(g.agent)} / ${project(g.project || null)}`;
            return `<tr class="${g.key === pattern ? "selected" : ""}">
          <td><button data-pattern="${esc(g.key)}" aria-pressed="${g.key === pattern}"><span>${esc(g.label)} ${icon("right", 13)}</span><small>${identity}</small></button></td>
          <td><div class="pattern-hit">${bar(g.affected, g.total, colors[3])}${num(g.affected)} / ${num(g.total)}</div></td>
          <td data-label="Incidents">${num(g.items.length)}</td><td data-label="Retries?">${g.retries ? num(g.retries) : "—"}</td>
          <td data-label="Recovered">${g.recovered ? num(g.recovered) : "—"}</td><td data-label="Median">${g.median === null ? "—" : elapsed(g.median)}</td>
        </tr>`;
          })
          .join(""),
      )}
      <p>Select a pattern to filter the log. Each bar shows the share of sessions affected for that agent and project. Medians include confirmed recoveries only. A dash means no evidence was recorded.</p>
    </section>`;
  }
  function loadHistory(snapshot: Snapshot, m: Summary) {
    if (!history) return;
    const request = new AbortController();
    loading = request;
    void history.load(m, snapshot.generatedAt, repo, request.signal).then(
      (rows) => {
        if (loading !== request) return;
        loading = undefined;
        const patterns = history.patterns(rows, m.activity);
        if (pattern && !patterns.ranked.some((group) => group.key === pattern)) pattern = "";
        archive = { report: m, data: { rows, patterns } };
        render(snapshot);
      },
      (error) => {
        if (loading !== request) return;
        loading = undefined;
        if (pending && pending !== snapshot) return render();
        archive = { report: m, error: error instanceof Error ? error.message : "Incident history is unavailable." };
        render(snapshot);
      },
    );
  }
  function incidentHistory(m: Summary) {
    if (!history) return "";
    if (!loading) {
      if (!archive) loadHistory(data, m);
      else if (pending && !printing) loadHistory(pending, calculate(pending, { tool, project: repo, days }));
    }
    if (archive?.error)
      return `<section class="card"><p role="alert">${esc(archive.error)} <button class="link" data-retry-history>Retry</button></p></section>`;
    if (!archive?.data) return `<section class="card" role="status"><p>Reading recorded incidents…</p></section>`;

    const status = (item: Outcome) =>
      item.advisory ? "Advisory" : item.resolvedAt === undefined ? "Unresolved" : "Recovered";
    const counts = { Unresolved: 0, Recovered: 0, Advisory: 0 };
    const { patterns, rows: all } = archive.data;
    const selected = patterns.ranked.find((group) => group.key === pattern);
    const incidents = selected?.items ?? all;
    for (const item of incidents) counts[status(item)]++;
    const matching = incidents.filter((item) => !state || status(item) === state);
    const { rows, pager } = paginate(matching);
    return `${failurePatterns(patterns, m.sessions.length)}<section class="card incident-history">
      <div class="row"><h2 id="incident-log" tabindex="-1">Incident log · ${num(matching.length)}</h2>${select("Outcome", "All outcomes", Object.keys(counts), state)}</div>
      ${selected ? `<button class="link" data-pattern="">${esc(selected.label)} · ${agent(selected.agent)} / ${project(selected.project || null)} ×</button>` : ""}
      <div class="history-totals">${Object.entries(counts)
        .map(([label, n]) => `<span>${label} <b>${num(n)}</b></span>`)
        .join("")}</div>
      <p>Select a session to replay the trigger. Unresolved means no recovery was recorded.</p>
      ${
        rows.length
          ? rows
              .map((item) => {
                const { trigger, reason, retries, startedAt, resolvedAt } = item;
                const stamp = new Date(trigger.at).toISOString();
                const result = status(item);
                const tone = item.advisory ? colors[2] : result === "Recovered" ? colors[0] : colors[3];
                return `<article class="history-entry" style="--tone:${tone}">
          <time datetime="${stamp}" title="${stamp}">${date(stamp, true)} <b>${stamp.slice(11, 19)}</b></time>
          <div><strong>${esc(reason)}</strong><small>${agent(trigger.agent)} / ${project(trigger.project || null)}${retries ? ` · ${num(retries)} possible ${retries === 1 ? "retry" : "retries"}` : ""}</small></div>
          <span>${result}${resolvedAt === undefined ? "" : ` in ${elapsed(resolvedAt - startedAt)}`}</span>
          <button class="replay-link" data-replay="${trigger.id}" data-step="${trigger.seq}" aria-label="Replay session ${trigger.id} at ${esc(reason)}">▶ #${trigger.id}</button>
        </article>`;
              })
              .join("")
          : empty("Issues", "No matching incidents", "Try a broader time range or a different outcome.")
      }
      ${pager}</section>`;
  }
  const replayLink = (id: number, issue?: number) =>
    `<button class="replay-link" data-replay="${id}" ${issue !== undefined ? `data-issue="${issue}"` : ""} aria-label="Replay session ${id}${issue !== undefined ? " at this issue" : ""}">▶ #${id}</button>`;
  function details(m: Summary) {
    if (tab === "Coverage") return coverageTable(m);
    if (tab === "Fixes") {
      const fixes = m.fixes.filter((f) => !state || f.state === state);
      const { rows, pager } = paginate(fixes);
      return `<section class="card"><div class="row"><h2>Loop attempts · ${num(fixes.length)}</h2>
        ${select("Outcome", "All outcomes", [...new Set(m.fixes.map((f) => f.state))], state)}</div>
        <p>Resolved means the evaluator accepted the change. Rates compare sessions with the selected signal in the ${windowDays} days before and after each edit. Each side needs at least ${minSessions} sessions in this view. Other changes may affect these rates.</p>
        ${fixRows(rows)}${pager}</section>`;
    }
    if (tab === "Issues") {
      // Number before filtering or paging so each link targets the same issue on the tape.
      const counts = new Map<number, number>();
      const issues = [];
      for (const item of m.issues) {
        const position = counts.get(item.id) ?? 0;
        counts.set(item.id, position + 1);
        if ((!category || item.kind === category) && (!session || item.id === session)) issues.push({ item, position });
      }
      const { rows, pager } = paginate(issues);
      return `<div class="grid even">${ranks("Issues by type", m.kinds, colors[3], true)}${ranks("Affected tools and operations", m.hotspots, colors[1])}</div>
        <section class="card"><div class="row"><h2>Issue log · ${num(issues.length)}</h2><div class="tools">${session ? `<button class="link" data-session="0">Session #${session} ×</button>` : ""}${select(
          "Type",
          "All types",
          m.kinds.map(([key]) => key),
          category,
        )}</div></div>
        <p>Failures with the same tool call ID count once per session and project.</p>
        ${
          issues.length
            ? table(
                ["Issue", "Operation", "Session", "Agent", "Project", "Time · UTC"],
                rows
                  .map(
                    ({ item: i, position }) =>
                      `<tr><td class="wraptext">${esc(i.kind)}${i.detail ? `<small class="detail">${esc(i.detail)}</small>` : ""}</td><td>${esc(i.operation)}</td><td>${replayLink(i.id, position)}</td><td>${agent(i.tool)}</td><td>${project(i.project)}</td><td>${time(i.at)}</td></tr>`,
                  )
                  .join(""),
              )
            : empty("Issues", "No matching issues", "Try a broader filter or a different session.")
        }${pager}</section>`;
    }
    const { rows, pager } = paginate(m.sessions);
    return `<section class="card"><h2>Session log · ${num(m.sessions.length)}</h2><p>Select a session number to replay its events. Numbers are specific to this report.</p>
      ${
        m.sessions.length
          ? table(
              ["Agent", "Session", "Project", "Events", "Tool calls", "Issues", "Last event · UTC"],
              rows
                .map(
                  (
                    s,
                  ) => `<tr><td>${label(s.tool)}</td><td>${replayLink(s.name)}</td><td>${s.projects.map(project).join(", ")}</td><td>${num(s.events)}</td><td>${s.callsAvailable ? num(s.calls) : "—"}</td>
        <td>${s.issues ? `<button class="link" style="margin-left:auto;color:var(--amber)" data-session="${s.name}">${num(s.issues)} ${icon("right", 13)}</button>` : "0"}</td><td>${time(s.at)}</td></tr>`,
                )
                .join(""),
            )
          : empty("Sessions", "No matching sessions", "Try a broader filter.")
      }${pager}</section>`;
  }
  function overviewReadings(m: Summary) {
    const totals = [
      ["Sessions", num(m.sessions.length), "Sessions"],
      ["Events", num(m.events), "Sessions"],
      ["Tool calls", m.callsAvailable ? num(m.calls) : "—", "Coverage"],
      ["Issues", num(m.issues.length), "Issues"],
    ];
    const facts = totals
      .map(([title, value, target]) => `<button data-tab="${target}"><small>${title}</small><b>${value}</b></button>`)
      .join("");
    const first = new Map<number, string>();
    for (const row of m.activity) {
      const previous = first.get(row.id);
      if (!previous || row.firstAt < previous) first.set(row.id, row.firstAt);
    }
    const counts = Array<number>(24).fill(0);
    for (const at of first.values()) counts[new Date(at).getUTCHours()]++;
    inspectors.set("hour", (input, i) => {
      const count = counts[i];
      const text = `${String(i).padStart(2, "0")}:00 UTC / ${num(count)} ${count === 1 ? "session" : "sessions"}`;
      input.setAttribute("aria-valuetext", text);
      get("hour-label").textContent = text;
      content.querySelectorAll(".histogram span").forEach((bar, index) => {
        bar.classList.toggle("selected", i === index);
      });
    });
    const peak = Math.max(...counts);
    const bars = counts
      .map(
        (count, i) =>
          `<span style="--height:${count ? Math.max(4, (100 * count) / peak) : 0}%">${i % 4 === 0 || i === 23 ? String(i).padStart(2, "0") : ""}</span>`,
      )
      .join("");
    return `<div class="readings"><div class="facts">${facts}</div><div class="hourly">
      <div class="row"><small>First activity</small><output id="hour-label" for="hour"></output></div>
      <div class="histogram"><div aria-hidden="true">${bars}</div><input type="range" min="0" max="23" id="hour" aria-label="First session activity by UTC hour" value="${counts.indexOf(peak)}"></div>
    </div></div>`;
  }
  function leaders(m: Summary, byAgent: boolean) {
    const rows = byAgent ? m.agents : m.projects;
    const attr = byAgent ? "agent" : "project";
    const fixed = byAgent ? data.scope.tool : data.scope.project;
    return `<section><div class="row"><h2>${byAgent ? "Agents" : "Projects"}</h2><small>Sessions</small></div>${rows
      .slice(0, byAgent ? rows.length : 6)
      .map((r, i) => {
        const title = byAgent && r.name ? agent(r.name) : project(r.name);
        return `<button class="leader" ${fixed || !r.name ? "disabled" : `data-${attr}="${esc(r.name)}"`} title="${title}"><small>${String(i + 1).padStart(2, "0")}</small><span class="trunc">${title}</span>${bar(r.sessions, rows[0].sessions, colors[0])}<span>${num(r.sessions)}</span><small>${pct(r.sessions, m.sessions.length)}</small></button>`;
      })
      .join("")}</section>`;
  }

  const content = get("content");
  if (monitor) content.before(monitor);
  let report: Summary;
  let previous: { data: Snapshot; scope: Scope } | undefined;
  let lastTab = tab;
  let lastMetric: Metric = metric;
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  function render(accepted?: Snapshot) {
    const scopeChanged =
      previous?.scope.tool !== tool || previous.scope.project !== repo || previous.scope.days !== days;
    if (scopeChanged || tab !== "Incidents") {
      loading?.abort();
      loading = undefined;
      archive = undefined;
      history?.clear();
    }
    // Keep rows, replay IDs and timestamp together until a replacement is
    // ready. A newer pending snapshot can load behind the completed one.
    const next = accepted ?? (!session && !printing && !loading && !archive?.data ? pending : undefined);
    if (next) {
      data = next;
      if (pending === next) pending = undefined;
      const entries = [...data.activity, ...data.fixes];
      agents = [...new Set(entries.map((item) => item.tool))].sort();
      projects = [...new Set(entries.flatMap((item) => (item.project ? [item.project] : [])))].sort();
      get("stamp").textContent = `Generated ${date(data.generatedAt, true)} · ${data.generatedAt.slice(11, 16)} UTC`;
    }
    inspectors.clear();
    if (scopeChanged || previous?.data !== data) {
      const scope = { tool, project: repo, days };
      report = accepted && archive ? archive.report : calculate(data, scope);
      previous = { data, scope };
      if (!accepted) archive = undefined;
    }
    const m = report;
    if (!m.end) {
      history?.clear();
      archive = undefined;
    }
    get("nav").innerHTML = tabs
      .map(
        (name, i) =>
          `<button aria-keyshortcuts="${i + 1}" data-tab="${name}" ${tab === name ? 'aria-current="page"' : ""}><kbd>${i + 1}</kbd>${name}</button>`,
      )
      .join("");
    const heading =
      tab === "Incidents"
        ? "Incident history"
        : tab === "Overview"
          ? "Activity overview"
          : tab === "Fixes"
            ? "Fix history"
            : tab;
    const period = m.end
      ? `${date(m.from, true)}${m.from === m.end ? "" : ` – ${date(m.end, true)}`} · UTC`
      : "No matching records";
    const title = `<div class="row title"><div class="heading"><h1 aria-label="${heading}">${tab === "Overview" ? "Snapshot" : heading}</h1><p>${period}</p></div>
      <div class="tools">
      ${tool || repo || days || state || session || category || pattern ? '<button class="link clear" id="clear" aria-keyshortcuts="Escape">Reset ×</button>' : ""}
      ${select("Agent", data.scope.tool ? agent(data.scope.tool) : "All agents", data.scope.tool ? [] : agents, tool)}
      ${select("Project", data.scope.project ? project(data.scope.project) : "All projects", data.scope.project ? [] : projects, repo)}
      ${select("Period", data.scope.days ? `${data.scope.days} day${data.scope.days === 1 ? "" : "s"}` : "All time", range.map(String), days ? String(days) : "")}
      </div></div>`;
    const recorded = (key: Summary["coverage"][number]["key"]) => {
      const total = m.coverage.find((row) => row.key === key)?.total;
      return total == null ? "—" : num(total);
    };
    const overview =
      () => `${overviewReadings(m)}${m.sessions.length ? `<div class="leaders">${leaders(m, true)}${leaders(m, false)}</div>` : ""}<div class="grid">${trend(m)}${distribution(m)}</div>
      <div class="grid even">${projectTable(m)}${ranks("Issues by type", m.kinds, colors[3], true, insight(m))}</div>
      <div class="grid even"><section class="card"><div class="row"><h2>Recent fixes</h2>${link("Fixes")}</div>${fixRows(m.fixes.slice(0, 4))}</section>${ranks("Most used tools", m.tools, colors[1])}</div>
      ${
        m.usage.sessions
          ? `<section class="card row" style="margin-bottom:16px"><div><h2>Recorded usage</h2><p>${num(m.usage.sessions)} of ${num(m.sessions.length)} sessions with usage in scope</p></div>
        <span>${num(m.usage.input)} input tokens</span><span>${num(m.usage.output)} output tokens</span>
        <span>$${m.usage.cost.toFixed(2)} estimated cost</span></section>`
          : ""
      }
      <div class="card row auxiliary"><h2>Other activity</h2><span>${num(m.events)} events</span><span>${recorded("subagent_start")} subagents started</span><span>${recorded("clarifying_question")} clarifications</span><span>${recorded("context_compression")} context compactions</span></div>`;
    content.innerHTML =
      title +
      (m.end
        ? tab === "Overview"
          ? overview()
          : tab === "Incidents"
            ? incidentHistory(m)
            : stats(m) + details(m)
        : `<section class="card">${empty("activity", "No matching activity", agents.length ? "Try a different project or agent." : "Check the report filters or run <code>agent-smith doctor</code> to verify collection.")}</section>`);
    if (monitor) monitor.hidden = tab !== "Overview";
    bindSliders();
    if (!printing && motion.matches) {
      if (lastTab !== tab) {
        const dx = tabs.indexOf(tab) > tabs.indexOf(lastTab) ? 8 : -8;
        content.animate(
          [
            { opacity: 0.5, transform: `translateX(${dx}px)` },
            { opacity: 1, transform: "none" },
          ],
          { duration: 250, easing: "cubic-bezier(.22,1,.36,1)" },
        );
      } else if (lastMetric !== metric) {
        content.querySelector(".signal")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 250 });
      }
    }
    lastTab = tab;
    lastMetric = metric;
  }
  get("print").innerHTML = icon("print");
  get("print").onclick = () => window.print();
  for (const event of ["beforeprint", "afterprint"])
    window.addEventListener(event, () => {
      printing = event === "beforeprint";
      render();
    });
  monitor?.addEventListener("snapshot", (event) => {
    const next = (event as CustomEvent<Snapshot>).detail;
    if (next.generatedAt === data.generatedAt) return;
    pending = next;
    // Coalesce updates while an accepted batch is in flight. The history
    // completion or snapshot conflict renders the latest queued report.
    if (session || printing || loading) return;
    const focus = document.activeElement;
    const id = focus && content.contains(focus) ? focus.id : "";
    const nav = get("nav").contains(focus);
    render();
    if (id) get(id)?.focus({ preventScroll: true });
    if (nav) document.querySelector<HTMLButtonElement>("nav [aria-current]")?.focus({ preventScroll: true });
  });
  function reset() {
    pattern = "";
    patternPage = 0;
    category = "";
    state = "";
    session = 0;
    page = 0;
  }
  function clearScope() {
    tool = "";
    repo = "";
    days = 0;
    reset();
    render();
  }
  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Escape" && get("clear")) return clearScope();
    if (event.target instanceof HTMLSelectElement) return;
    if (/^[1-9]$/.test(event.key) && Number(event.key) <= tabs.length) {
      event.preventDefault();
      get("nav").querySelectorAll("button")[Number(event.key) - 1].click();
    }
  });
  content.addEventListener("change", (event) => {
    const el = event.target;
    if (!(el instanceof HTMLSelectElement)) return;
    page = 0;
    if (el.id === "Type") category = el.value;
    else if (el.id === "Outcome") state = el.value;
    else {
      reset();
      if (el.id === "Agent") tool = el.value;
      if (el.id === "Project") repo = el.value;
      if (el.id === "Period") days = Number(el.value);
    }
    render();
    get(el.id)?.focus({ preventScroll: true });
  });
  document.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (!button || button.closest("dialog") || button.id === "print" || monitor?.contains(button)) return;
    if (button.hasAttribute("data-crt")) {
      const clean = document.documentElement.classList.toggle("clean");
      button.setAttribute("aria-pressed", String(!clean));
      return;
    }
    if (button.id === "clear") return clearScope();
    const attrs = button.dataset;
    if (attrs.patternPage !== undefined) {
      patternPage += Number(attrs.patternPage);
      render();
      get("patterns-title").focus();
      return;
    }
    if (attrs.pattern !== undefined) {
      pattern = attrs.pattern === pattern ? "" : attrs.pattern;
      page = 0;
      state = "";
      render();
      const target = get(pattern ? "incident-log" : "patterns-title");
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
      return;
    }
    if (attrs.retryHistory !== undefined) {
      archive = undefined;
      render();
      return;
    }
    if (attrs.replay) {
      const id = Number(attrs.replay);
      const row = report.sessions.find((s) => s.name === id);
      if (row)
        void replay({
          title: `${row.tool} / Session #${id}`,
          source: monitor
            ? { kind: "session", session: id, generated: data.generatedAt }
            : { kind: "offline", steps: data.replay?.[id] ?? [] },
          project: repo,
          from: report.from,
          step: attrs.step === undefined ? undefined : Number(attrs.step),
          issueFromEnd: attrs.issue === undefined ? undefined : Number(attrs.issue),
        });
      return;
    }
    if (attrs.metric) metric = attrs.metric as Metric;
    else if (attrs.page) page += Number(attrs.page);
    else {
      reset();
      if (attrs.tab) tab = attrs.tab;
      if (attrs.agent) tool = data.scope.tool || attrs.agent === tool ? "" : attrs.agent;
      if (attrs.project) repo = data.scope.project ? "" : attrs.project;
      if (attrs.kind || attrs.session) {
        tab = "Issues";
        category = attrs.kind ?? "";
        session = Number(attrs.session ?? 0);
      }
    }
    render();
    if (attrs.metric)
      document.querySelector<HTMLButtonElement>(`[data-metric="${metric}"]`)?.focus({ preventScroll: true });
    else if (attrs.page) document.querySelector(".pager")?.closest("section")?.scrollIntoView();
    else {
      if (attrs.tab) document.querySelector<HTMLButtonElement>("nav [aria-current]")?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  });
  render();
}
