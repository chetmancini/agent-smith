import { healthRegistration, runDoctor } from "../doctor";
import { capabilitiesFor } from "./coverage";
import type { collectLiveDashboard } from "./data";

interface TelemetryHealth {
  tool: string;
  registration: ReturnType<typeof healthRegistration>;
  lastEvent: string | null;
  lastCall: string | null;
  observed: number;
  supported: number;
}

// Registration can change between snapshots. Read it on demand, using only
// scoped activity and the last call captured during projection for telemetry.
export function telemetryHealth({ snapshot, lastCalls }: ReturnType<typeof collectLiveDashboard>): TelemetryHealth[] {
  const { hosts, repoRoot } = runDoctor();
  const { scope, activity } = snapshot;
  const rows: TelemetryHealth[] = [];
  for (const host of hosts) {
    const tool = host.host;
    if (scope.tool && scope.tool !== tool) continue;
    const days = activity.filter((row) => row.tool === tool);
    if (scope.project && !days.length) continue;
    const supported = capabilitiesFor([tool]).filter(
      ({ key, hosts }) => key !== "usage" && (hosts[0].support === "limited" || hosts[0].support === "supported"),
    );
    const lastEvent = days.reduce((at, day) => (day.at > at ? day.at : at), "");
    rows.push({
      tool,
      registration: healthRegistration(host, repoRoot),
      lastEvent: lastEvent || null,
      lastCall: lastCalls.get(tool) ?? null,
      observed: supported.filter(({ key }) => days.some((day) => day.recorded[key])).length,
      supported: supported.length,
    });
  }
  return rows.sort((a, b) => a.tool.localeCompare(b.tool));
}

// Embedded only in live dashboards. Keep health failures independent of watch.
export function mountHealth(panel: HTMLElement) {
  const health = document.createElement("details");
  health.className = "health";
  health.innerHTML = `<summary>Telemetry health</summary>
    <div class="health-body" aria-live="polite">Checking registrations…</div>
    <p>Counts show hook types seen out of those supported, including partial support. Some only fire on errors. Run <code>agent-smith doctor</code> for setup details.</p>`;
  panel.append(health);
  const body = health.querySelector<HTMLElement>(".health-body");
  if (!body) return;
  const status: Record<TelemetryHealth["registration"], string> = {
    pass: "Registered",
    skip: "CLI not found",
    fail: "Check setup",
    warn: "Check setup",
    "review-hooks": "Review /hooks",
    unverified: "Unverified",
  };
  function stamp(cell: HTMLTableCellElement, label: string, at: string | null) {
    cell.dataset.label = label;
    if (!at || !Number.isFinite(Date.parse(at))) {
      cell.textContent = "—";
      return;
    }
    const time = document.createElement("time");
    time.dateTime = time.title = at;
    time.textContent = new Date(at).toISOString().slice(0, 19).replace("T", " ");
    cell.append(time);
  }
  function table(rows: TelemetryHealth[]) {
    const grid = document.createElement("table");
    grid.innerHTML =
      "<thead><tr><th>Agent</th><th>Registration</th><th>Last event · UTC</th><th>Last tool call · UTC</th><th>Hook types</th></tr></thead>";
    const tbody = grid.createTBody();
    for (const row of rows) {
      const tr = tbody.insertRow();
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = row.tool;
      tr.append(th);
      const state = tr.insertCell();
      state.dataset.state = row.registration;
      state.textContent = status[row.registration] ?? "Unknown";
      stamp(tr.insertCell(), "Last event · UTC", row.lastEvent);
      stamp(tr.insertCell(), "Last call · UTC", row.lastCall);
      tr.insertCell().textContent = `${row.observed} / ${row.supported}`;
    }
    return grid;
  }
  let timer: ReturnType<typeof setTimeout>;
  let checking = false;
  let previous = "";
  async function refresh() {
    if (!health.open || document.hidden || checking || !body) return;
    checking = true;
    try {
      const response = await fetch("health", { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw Error();
      const text = await response.text();
      if (text === previous) return;
      const rows: TelemetryHealth[] = JSON.parse(text);
      body.replaceChildren(rows.length ? table(rows) : "No activity in this report.");
      previous = text;
    } catch {
      previous = "";
      body.textContent = "Health check unavailable. Retrying…";
    } finally {
      checking = false;
      timer = setTimeout(refresh, 30000);
    }
  }
  function resume() {
    clearTimeout(timer);
    void refresh();
  }
  health.ontoggle = resume;
  document.addEventListener("visibilitychange", resume);
}
