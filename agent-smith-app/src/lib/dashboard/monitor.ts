import type { ReplayStep } from "./model";
import type { createReplay } from "./replay";
import type { channels, createFeed, MonitorEvent } from "./feed";

type Reading = ReturnType<typeof channels>;

// Embedded in the live page. Monitor events and report revisions share one poll.
export function monitor(
  feed: ReturnType<typeof createFeed>,
  openReplay: ReturnType<typeof createReplay>,
  names: ReadonlyMap<string, string>,
  windowMs: number,
) {
  const panel = document.createElement("section");
  panel.className = "monitor";
  const esc = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const num = (n: number) => String(n).padStart(2, "0");
  const clock = (t: number) => new Date(t).toISOString().slice(11, 19);
  const name = (t: string) => names.get(t) ?? t.charAt(0).toUpperCase() + t.slice(1);
  const age = (seconds: number) =>
    seconds < 60
      ? `${seconds}s`
      : seconds < 3600
        ? `${Math.floor(seconds / 60)}m`
        : seconds < 86400
          ? `${Math.floor(seconds / 3600)}h`
          : `${Math.floor(seconds / 86400)}d`;
  const symbols = "ヲアイエオカキサシツテナハミリヨ01:3<>8";
  const rain = Array.from({ length: 46 }, (_, i) => {
    const column = Array.from({ length: 24 }, (_, j) => symbols[(i * 17 + j * 7 + i * j) % symbols.length]).join("");
    return `<i style="margin-top:${((i * 47) % 189) - 160}px;opacity:${0.21 + ((i * 31) % 10) / 13}">${esc(column)}</i>`;
  }).join("");
  panel.innerHTML = `<div class="monitor-head"><h1>Agent monitor</h1><span class="count" title="Active sessions reported within ${windowMs / 60000} minutes, excluding stops and ends"></span>
    <div class="rate" hidden title="Events by second over the last minute">
      <svg viewBox="0 0 600 32" preserveAspectRatio="none" aria-hidden="true"><path/></svg>
      <span class="rate-count"></span>
    </div><time></time></div>
  <div class="receivers"><div class="bank">
  <div class="channel guide"><span>CH</span><span>Agent / Project</span><span class="time-axis"><span>−15m</span><span>−10</span><span>−05</span><span>Now</span></span><span>State</span><span>Last</span></div>
  <div class="stations">Connecting to watch…</div></div>
  <div class="routes" aria-hidden="true"><svg preserveAspectRatio="none"></svg></div>
  <section class="tape"><div class="rain" aria-hidden="true">${rain}</div><div class="feed" aria-hidden="true"><div class="brackets"></div></div>
  <div class="tape-head"><button class="source"></button><button class="replay-link" hidden>▶ Replay</button><button class="camera" aria-pressed="false" title="Toggle camera artwork">CAM</button></div>
  <div class="stream"></div></section></div>
  <section class="incidents" aria-label="Live incidents" hidden><div class="alerts"></div></section>
  <details class="recoveries" hidden><summary></summary><div class="outcomes"></div></details>`;
  function get<T extends Element = HTMLElement>(selector: string, root: Element = panel): T {
    const element = root.querySelector<T>(selector);
    if (!element) throw Error(`Missing monitor element ${selector}`);
    return element;
  }
  const stations = get(".stations");
  const camera = get(".camera");
  const source = get<HTMLButtonElement>(".source");
  const stream = get(".stream");
  const replay = get<HTMLButtonElement>(".replay-link");
  const incidents = get(".incidents");
  const alerts = get(".alerts");
  const recoveries = get<HTMLDetailsElement>(".recoveries");
  const outcomes = get(".outcomes");
  replay.onclick = () => replayChannel();
  function replayChannel(trigger?: MonitorEvent) {
    const events = feed.selectedEvents(trigger?.id);
    if (!events.length || !instance) return;
    const step = (hit: MonitorEvent): ReplayStep => [
      new Date(hit.at).toISOString(),
      hit.project,
      hit.kind,
      hit.operation,
    ];
    void openReplay({
      trigger: trigger && step(trigger),
      title: `${name(events[0].agent)} / CH ${events[0].id}`,
      source: {
        kind: "channel",
        channel: events[0].id,
        instance,
        sequence: Math.max(...events.map((hit) => hit.seq)),
        buffer: events.map(step),
      },
    });
  }
  const setCam = (on: boolean) => {
    camera.setAttribute("aria-pressed", String(on));
    get(".tape").classList.toggle("portrait", on);
  };
  setCam(location.hash === "#camera");
  window.addEventListener("hashchange", () => setCam(location.hash === "#camera"));
  camera.onclick = () => setCam(camera.getAttribute("aria-pressed") !== "true");
  // Animate only a continuous foreground feed. The first reply, reconnects and
  // skipped history are snapshots, even when they contain very recent hits.
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const routes = get(".routes");
  const wires = get<SVGSVGElement>(".routes svg");
  const rate = get(".rate");
  const ratePath = get<SVGPathElement>(".rate path");
  const ease = "cubic-bezier(.22,1,.36,1)";
  const canMove = () => motion.matches && !panel.hidden && !document.hidden;
  const setText = (element: Element, value: string) => {
    if (element.textContent !== value) element.textContent = value;
  };
  function showRate({ bins, selected }: Reading, slide: boolean) {
    const total = bins.reduce((sum, n) => sum + n, 0);
    setText(
      get(".rate-count"),
      `${selected === undefined ? "" : `${id(selected)} · `}${total} ${total === 1 ? "event" : "events"} / 60s`,
    );
    const trace = bins
      .map((n, i) => {
        const x = 10 * i + 5;
        const h = Math.min(22, 6 + Math.log2(n + 1) * 4);
        return n ? `H${x - 4}L${x} ${26 - h}L${x + 4} 26` : "";
      })
      .join("");
    const d = `M0 26${trace}H600`;
    if (ratePath.getAttribute("d") === d) return;
    ratePath.setAttribute("d", d);
    if (slide)
      ratePath.animate([{ transform: "translateX(10px)" }, { transform: "translateX(0)" }], {
        duration: 250,
        easing: ease,
      });
  }

  // Keep DOM identity (including keyboard focus) as channels change rank and
  // old tape entries move down. Take both sets of measurements in batches.
  function reconcile(list: HTMLElement, keys: number[], create: (index: number) => HTMLElement, animate: boolean) {
    const elements = Array.from(list.children) as HTMLElement[];
    if (elements.length === keys.length && elements.every((el, i) => el.dataset.key === String(keys[i])))
      return elements;
    const old = new Map(elements.map((el) => [el.dataset.key, el]));
    const before = new Map<HTMLElement, number>();
    if (animate) for (const el of old.values()) before.set(el, el.offsetTop);
    const focused = document.activeElement;
    if (!old.size) list.replaceChildren();
    const ordered = keys.map((n, i) => {
      const key = String(n);
      const el = old.get(key) ?? create(i);
      old.delete(key);
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] ?? null);
      return el;
    });
    for (const el of old.values()) el.remove();
    if (focused instanceof HTMLElement && document.activeElement !== focused && list.contains(focused))
      focused.focus({ preventScroll: true });
    if (animate) {
      const offsets = ordered.map((el) => (before.get(el) ?? el.offsetTop) - el.offsetTop);
      ordered.forEach((el, i) => {
        if (offsets[i])
          el.animate([{ transform: `translateY(${offsets[i]}px)` }, { transform: "translateY(0)" }], {
            duration: 250,
            easing: ease,
          });
      });
    }
    return ordered;
  }

  // Each tape record terminates one route. Geometry follows the visible
  // station list, including keyboard scrolling, wrapping and viewport changes.
  function connect(fresh?: Set<number>) {
    if (!routes.clientWidth) return;
    const height = routes.clientHeight;
    const positions = new Map<string, number>();
    for (const row of stations.querySelectorAll<HTMLElement>(".station")) {
      const y = row.offsetTop + row.offsetHeight / 2 - stations.scrollTop;
      if (y >= 0 && y <= stations.clientHeight) positions.set(row.dataset.channel ?? "", y);
    }
    const lines = Array.from(stream.querySelectorAll<HTMLElement>("[data-key]"), (el) => ({
      key: el.dataset.key ?? "",
      channel: el.dataset.channel ?? "",
      end: el.offsetTop + el.offsetHeight / 2,
    }));
    wires.setAttribute("viewBox", `0 0 100 ${height}`);
    const old = new Map(Array.from(wires.querySelectorAll("g"), (g) => [g.dataset.key, g]));
    for (const [index, { key, channel, end }] of lines.entries()) {
      const start = positions.get(channel);
      if (start === undefined) continue;
      let g = old.get(key);
      old.delete(key);
      if (!g) {
        g = document.createElementNS("http://www.w3.org/2000/svg", "g");
        g.dataset.key = key;
        g.dataset.channel = channel;
        g.innerHTML = '<path class="wire"/><path class="packet" pathLength="100"/>';
        wires.append(g);
      }
      const d = `M0 ${start} C45 ${start} 55 ${end} 100 ${end}`;
      for (const path of g.children) if (path.getAttribute("d") !== d) path.setAttribute("d", d);
      g.classList.toggle("linked", channel === highlighted);
      g.classList.toggle("pinned", Number(channel) === current?.selected);
      if (fresh?.has(Number(key))) {
        g.querySelector(".packet")?.animate(
          [
            { strokeDashoffset: "12", opacity: 0 },
            { offset: 0.12, opacity: 1 },
            { offset: 0.85, opacity: 1 },
            { strokeDashoffset: "-100", opacity: 0 },
          ],
          { duration: 400, delay: index * 40 },
        );
      }
    }
    for (const g of old.values()) g.remove();
  }
  new ResizeObserver(() => connect()).observe(routes);
  stations.onscroll = () => connect();
  let highlighted: string | undefined;
  function highlight(target: EventTarget | null) {
    const id = target instanceof Element ? target.closest<HTMLElement>("[data-channel]")?.dataset.channel : undefined;
    if (id === highlighted) return;
    highlighted = id;
    for (const el of panel.querySelectorAll("[data-channel]")) {
      el.classList.toggle("linked", !!id && el.getAttribute("data-channel") === id);
    }
  }
  panel.onpointerover = (e) => highlight(e.target);
  panel.onpointerleave = () => highlight(document.activeElement);
  panel.addEventListener("focusin", (e) => highlight(e.target));
  panel.addEventListener("focusout", (e) => highlight(e.relatedTarget));

  let current: Reading | undefined;
  const id = (n: number) => `#${num(n)}`;
  function paint(data?: Reading, arrivals = new Set<number>()) {
    const previous = current;
    current = data;
    const status = document.querySelector<HTMLElement>("[data-status]");
    if (status) {
      setText(status, data ? "Watching" : "Disconnected");
      status.classList.toggle("online", !!data);
    }
    setText(get("time"), data ? `${clock(data.now)} UTC` : "");
    const count = get(".count");
    setText(count, data ? `${data.count} active` : "Retrying");
    rate.hidden = !data;
    panel.classList.toggle("receiving", !!data?.count);
    if (!data) {
      replay.hidden = true;
      source.disabled = true;
      setText(stations, "Watcher unavailable. Retrying…");
      stream.replaceChildren();
      incidents.hidden = true;
      alerts.replaceChildren();
      recoveries.hidden = true;
      outcomes.replaceChildren();
      wires.replaceChildren();
      source.textContent = "Event tape";
      return;
    }
    const { now } = data;
    const moving = !!previous && now - previous.now < 3500 && canMove();
    const fresh = moving ? arrivals : new Set<number>();
    if (moving && previous.count !== data.count)
      count.animate(
        [
          { opacity: 0.45, transform: "translateY(4px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 150, easing: ease },
      );

    const { selected } = data;
    rate.title =
      selected !== undefined
        ? `Events per second for ${id(selected)} over the last minute`
        : "Events per second over the last minute";
    showRate(data, moving && Math.floor(now / 1000) - Math.floor(previous.now / 1000) === 1);
    replay.hidden = selected === undefined;
    source.disabled = selected === undefined;
    setText(source, selected === undefined ? "Event tape" : `← Tape / ${id(selected)}`);
    showStations(data, moving, fresh);
    showTape(data.tape, moving, fresh);
    showIncidents(data.incidents, moving, fresh);
    showRecoveries(data, moving);
    if (data.tape.length) connect(fresh);
    else wires.replaceChildren();
  }

  function showIncidents(items: Reading["incidents"], moving: boolean, fresh: Set<number>) {
    incidents.hidden = !items.length;
    const buttons = reconcile(
      alerts,
      items.map(({ trigger }) => trigger.seq),
      (i) => {
        const { trigger } = items[i];
        const el = document.createElement("button");
        el.dataset.key = String(trigger.seq);
        el.dataset.channel = String(trigger.id);
        el.innerHTML = `<b>◆ ${id(trigger.id)}</b><span></span><time>${clock(trigger.at)}</time><strong>▶ Replay</strong>`;
        el.onclick = () => replayChannel(trigger);
        if (fresh.has(trigger.seq))
          get("b", el).animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 420, iterations: 3 });
        return el;
      },
      moving,
    );
    items.forEach(({ reason, stalled }, i) => {
      setText(get("span", buttons[i]), stalled ? `${reason} · no activity for 2m+` : reason);
      buttons[i].title =
        "Replay incident · " +
        (stalled
          ? "Possible stall after repeated failures. Telemetry may be incomplete."
          : `Observed within ${windowMs / 60000} minutes`);
    });
  }

  function showRecoveries({ outcomes: items, now }: Reading, moving: boolean) {
    recoveries.hidden = !items.length;
    const recovered = items.filter((item) => item.resolvedAt !== undefined).length;
    const visible = items.slice(0, 20);
    const limit = items.length > visible.length ? ` · showing ${visible.length} of ${items.length}` : "";
    setText(
      get("summary", recoveries),
      `Recovery watch · ${items.length - recovered} unresolved · ${recovered} recovered${limit}`,
    );
    const buttons = reconcile(
      outcomes,
      visible.map(({ trigger }) => trigger.seq),
      (i) => {
        const { trigger } = visible[i];
        const el = document.createElement("button");
        el.dataset.key = String(trigger.seq);
        el.dataset.channel = String(trigger.id);
        el.innerHTML = `<b>${id(trigger.id)}</b><span></span><small></small><strong></strong>`;
        el.title = "Replay triggering event";
        el.onclick = () => replayChannel(trigger);
        return el;
      },
      moving && recoveries.open,
    );
    visible.forEach(({ reason, startedAt, resolvedAt, retries }, i) => {
      const button = buttons[i];
      const elapsed = (resolvedAt ?? now) - startedAt;
      const seconds = Math.floor(elapsed / 1000);
      const duration = seconds === 0 ? "<1s" : seconds < 60 ? age(seconds) : `${age(seconds)} ${num(seconds % 60)}s`;
      button.classList.toggle("resolved", resolvedAt !== undefined);
      setText(get("span", button), reason);
      setText(get("small", button), retries ? `${retries} possible ${retries === 1 ? "retry" : "retries"}` : "");
      setText(
        get("strong", button),
        resolvedAt !== undefined ? `Recovered in ${duration}` : `Unresolved · ${duration}`,
      );
    });
  }

  function showStations({ rows, selected, now }: Reading, moving: boolean, fresh: Set<number>) {
    const channels = reconcile(
      stations,
      rows.map((row) => row.id),
      (index) => {
        const row = rows[index];
        const el = document.createElement("button");
        el.className = "channel station";
        el.dataset.key = String(row.id);
        el.dataset.channel = String(row.id);
        el.innerHTML = `<span>${id(row.id)}</span><span class="station-name">${esc(name(row.last.agent))} <span></span></span>
        <span class="track" aria-hidden="true"></span><span class="state"></span><span class="age"></span>`;
        return el;
      },
      moving,
    );
    if (!rows.length) setText(stations, "Waiting for the first event…");
    rows.forEach((row, i) => {
      const button = channels[i];
      const { last, state, marks } = row;
      const delta = Math.floor((now - last.at) / 1000);
      button.classList.toggle("active", row.active);
      button.classList.toggle("warning", !!row.incident);
      button.setAttribute("aria-pressed", String(row.id === selected));
      const project = last.project || "Unassigned";
      button.title = `${project} · ${clock(last.at)} UTC`;
      setText(get(".station-name span", button), project);
      const label = get(".state", button);
      setText(label, state);
      label.title = row.incident?.reason ?? state;
      setText(get(".age", button), delta < 0 ? "Future" : age(delta));
      const track = get(".track", button);
      const incidentBin = row.incident ? Math.floor((now - row.incident.trigger.at) / 10000) : -1;
      const ticks = Array.from(
        marks,
        ([bin, n]) =>
          `<i${bin === incidentBin ? ' class="fault"' : ""} style="right:${(bin / 90) * 100}%;height:${Math.min(100, 38 + n * 11)}%"></i>`,
      ).join("");
      if (track.innerHTML !== ticks) track.innerHTML = ticks;
      if (fresh.has(last.seq)) {
        button.animate([{ backgroundColor: "#ffca7942" }, { backgroundColor: "transparent" }], {
          duration: 500,
          easing: "ease-out",
        });
        track.animate([{ filter: "brightness(2)" }, { filter: "brightness(1)" }], { duration: 400 });
      }
    });
  }
  function showTape(events: MonitorEvent[], moving: boolean, fresh: Set<number>) {
    reconcile(
      stream,
      events.map((e) => e.seq),
      (i) => {
        const e = events[i];
        const el = document.createElement("div");
        el.dataset.key = String(e.seq);
        el.classList.toggle("linked", String(e.id) === highlighted);
        el.dataset.channel = String(e.id);
        const label =
          e.kind === "tool_attempt" && e.operation
            ? e.operation
            : [e.kind.replaceAll("_", " "), e.operation].filter(Boolean).join(" / ");
        el.innerHTML = `<time>${clock(e.at)}</time><b>${id(e.id)}</b><span>${esc(label)}</span>`;
        if (fresh.has(e.seq)) {
          el.animate(
            [
              { opacity: 0.3, transform: "translateY(-8px)" },
              { offset: 0.5, opacity: 1, transform: "none" },
              { offset: 0.7, backgroundColor: "#ffc28126", color: "#ffc281" },
              { backgroundColor: "transparent" },
            ],
            { duration: 500, delay: i * 40, fill: "backwards" },
          );
        }
        return el;
      },
      moving,
    );
    if (!events.length) setText(stream, "No events");
  }

  source.onclick = () => paint(feed.select(undefined, Date.now()));
  stations.onclick = (e) => {
    const value = e.target instanceof Element ? e.target.closest("button")?.dataset.channel : undefined;
    if (!value) return;
    const data = feed.select(Number(value), Date.now());
    if (data.selected !== undefined) stations.scrollTop = 0;
    paint(data);
  };

  let instance: string | null = null;
  let published: string | null = null;
  async function poll() {
    try {
      const res = await fetch("signals", {
        headers: { "X-Smith-After": String(feed.cursor()) },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw Error("Watch disconnected");
      const boot = res.headers.get("X-Smith-Instance");
      if (instance && instance !== boot) {
        // Channel and sequence numbers are also DOM keys. Evict the old
        // elements before the restarted server reuses those numbers.
        highlighted = undefined;
        paint(feed.reset(Date.now()));
        published = null;
        instance = boot;
        return;
      }
      instance = boot;
      const batch: MonitorEvent[] = await res.json();
      const { data, fresh } = feed.receive(batch, Date.now());
      paint(data, fresh);
      const next = res.headers.get("X-Smith-Snapshot") ?? res.headers.get("X-Smith-Revision");
      if (next && next !== published) {
        const snapshot = await fetch("snapshot", { signal: AbortSignal.timeout(10000) });
        if (!snapshot.ok) throw Error("Report unavailable");
        panel.dispatchEvent(new CustomEvent("snapshot", { detail: await snapshot.json() }));
        published = next;
      }
    } catch {
      feed.disconnect();
      paint();
    } finally {
      setTimeout(poll, 1000);
    }
  }
  void poll();
  return panel;
}
