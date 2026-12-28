import type { ReplayStep } from "./model";

// Embedded in HTML. Never infer success from silence, a stop, or a later call.
export function replayFrames(steps: ReplayStep[]) {
  const failed = new Set<string>();
  const issues = new Set([
    "tool_failure",
    "command_failure",
    "permission_denied",
    "permission_auto_denied",
    "test_failure_loop",
    "session_error",
    "stop_failure",
  ]);
  return steps.map(([at, project, kind, operation]) => {
    const key = JSON.stringify([project, operation]);
    const issue = issues.has(kind);
    const retry = kind === "tool_attempt" && !!operation && failed.delete(key);
    if (operation && (kind === "tool_failure" || kind === "command_failure")) failed.add(key);
    if (kind === "tool_success") failed.delete(key);
    const tone = issue ? "fault" : retry ? "retry" : kind === "test_recovered" ? "recovery" : "normal";
    const label = retry
      ? "Possible retry"
      : kind === "test_recovered"
        ? "Tests passed after loop"
        : kind.replaceAll("_", " ");
    return { at, project, label, operation, tone, issue };
  });
}

export interface ReplayRequest {
  title: string;
  steps?: ReplayStep[];
  buffer?: ReplayStep[];
  channel?: number;
  instance?: string;
  session?: number;
  generated?: string;
  from?: string;
  issueAt?: string;
  project?: string;
}

// Only live dashboards embed this transport.
export function loadReplay(source: ReplayRequest, controller: AbortController) {
  return fetch("replay", {
    headers: source.channel
      ? { "X-Smith-Channel": String(source.channel), "X-Smith-Instance": source.instance ?? "" }
      : { "X-Smith-Session": String(source.session), "X-Smith-Snapshot": source.generated ?? "" },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
  });
}

// One frozen tape per open dialog. A fresh live snapshot can renumber sessions.
export function createReplay(prepare: typeof replayFrames, load?: typeof loadReplay) {
  const dialog = document.createElement("dialog");
  dialog.className = "replay";
  dialog.setAttribute("aria-labelledby", "replay-title");
  dialog.innerHTML = `<div class="deck-head"><div><small>Session replay</small><h2 id="replay-title"></h2></div>
    <button class="eject" aria-label="Close replay">Close ×</button></div>
    <p class="deck-status" role="status"></p>
    <div class="deck" hidden>
      <div class="readout"><time></time><span></span></div>
      <div class="scope-track"><div class="marks" aria-hidden="true"></div>
        <input type="range" min="0" value="0" aria-label="Replay position"></div>
      <div class="transport">
        <button class="back" aria-label="Previous event">|◀</button><button class="play">▶ Play</button>
        <button class="next" aria-label="Next event">▶|</button>
        <select aria-label="Playback speed" title="Events per second"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option><option value="8">8×</option></select>
        <button class="jump">Next issue ↓</button>
      </div>
      <div class="frames"></div>
      <div class="deck-foot"><span class="counter"></span><span>← → Step · Esc Close</span></div>
    </div>`;
  document.body.append(dialog);
  function get<T extends HTMLElement = HTMLElement>(selector: string) {
    const el = dialog.querySelector<T>(selector);
    if (!el) throw Error(`Missing replay control ${selector}`);
    return el;
  }
  const range = get<HTMLInputElement>("input");
  const speed = get<HTMLSelectElement>("select");
  const play = get<HTMLButtonElement>(".play");
  const back = get<HTMLButtonElement>(".back");
  const next = get<HTMLButtonElement>(".next");
  const jump = get<HTMLButtonElement>(".jump");
  const rows = get(".frames");
  const status = get(".deck-status");
  let frames: ReturnType<typeof prepare> = [];
  let index = 0;
  let timer: number | undefined;
  let request: AbortController | undefined;
  function pause() {
    window.clearInterval(timer);
    timer = undefined;
    play.textContent = "▶ Play";
  }
  function show(position: number) {
    index = Math.min(frames.length - 1, Math.max(0, position));
    const current = frames[index];
    range.value = String(index);
    range.setAttribute(
      "aria-valuetext",
      `Event ${index + 1} of ${frames.length}, ${current.label} ${current.operation}`,
    );
    get(".scope-track").style.setProperty("--position", `${(100 * index) / Math.max(1, frames.length - 1)}%`);
    get("time").textContent = current.at.slice(11, 23);
    get(".readout span").textContent = `${current.at.slice(0, 10)} UTC`;
    get(".counter").textContent = `Event ${index + 1} / ${frames.length}`;
    back.disabled = index === 0;
    next.disabled = index === frames.length - 1;
    if (next.disabled) pause();
    const start = Math.max(0, Math.min(index - 3, frames.length - 7));
    const visible = frames.slice(start, start + 7).map((frame, offset) => {
      const button = document.createElement("button");
      button.className = frame.tone;
      button.dataset.index = String(start + offset);
      if (index === start + offset) button.setAttribute("aria-current", "step");
      for (const text of [frame.at.slice(11, 19), frame.label, frame.operation, frame.project || "—"]) {
        const span = document.createElement("span");
        span.textContent = text;
        span.title = text;
        button.append(span);
      }
      return button;
    });
    rows.replaceChildren(...visible);
  }
  function seek(position: number) {
    pause();
    show(position);
  }
  function start() {
    pause();
    if (next.disabled) show(0);
    play.textContent = "Ⅱ Pause";
    timer = window.setInterval(() => show(index + 1), 1000 / Number(speed.value));
  }
  speed.onchange = () => {
    if (timer !== undefined) start();
  };
  play.onclick = () => (timer === undefined ? start() : pause());
  back.onclick = () => seek(index - 1);
  next.onclick = () => seek(index + 1);
  jump.onclick = () => {
    const at = frames.findIndex((f, i) => i > index && f.issue);
    seek(at < 0 ? frames.findIndex((f) => f.issue) : at);
  };
  range.oninput = () => seek(Number(range.value));
  rows.onclick = (e) => {
    const target = e.target instanceof Element ? e.target.closest("button") : null;
    if (target) {
      seek(Number(target.dataset.index));
      get('[aria-current="step"]').focus({ preventScroll: true });
    }
  };
  dialog.onkeydown = (e) => {
    e.stopPropagation();
    if (e.target === speed || !frames.length || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      seek(index + (e.key === "ArrowLeft" ? -1 : 1));
    }
  };
  get(".eject").onclick = () => dialog.close();
  dialog.onclose = () => {
    request?.abort();
    pause();
    frames = [];
    rows.replaceChildren();
  };
  return async (source: ReplayRequest) => {
    if (dialog.open) return;
    get("#replay-title").textContent = source.title;
    get(".deck").hidden = true;
    status.hidden = false;
    status.textContent = "Loading recorded events…";
    dialog.showModal();
    const controller = new AbortController();
    request = controller;
    let steps = source.steps;
    if (!steps && load) {
      try {
        const response = await load(source, controller);
        if (response.status === 409 && !source.buffer) {
          status.textContent = "The report changed. Close replay and select the session again.";
          return;
        }
        if (!response.ok) throw Error();
        steps = (await response.json()) as ReplayStep[];
      } catch {
        if (controller.signal.aborted) return;
        if (!source.buffer) {
          status.textContent = "Replay unavailable. Check the dashboard connection and try again.";
          return;
        }
      }
    }
    if (controller.signal.aborted) return;
    // The monitor may have received newer events than the last completed
    // rollup. Use one consistent source rather than guessing event identity.
    if (source.buffer && (!steps?.length || (source.buffer.at(-1)?.[0] ?? "") > steps[steps.length - 1][0])) {
      steps = source.buffer;
      get("#replay-title").textContent = `${source.title} · Live buffer`;
    }
    frames = prepare(
      (steps ?? []).filter(
        ([at, project]) => (!source.project || project === source.project) && (!source.from || at >= source.from),
      ),
    );
    if (!frames.length) {
      status.textContent = "No events recorded in this view.";
      return;
    }
    status.hidden = true;
    get(".deck").hidden = false;
    const count = frames.filter((f) => f.issue).length;
    jump.disabled = !count;
    jump.textContent = count ? `Next issue ↓ (${count})` : "No issues";
    play.disabled = range.disabled = frames.length === 1;
    range.max = String(frames.length - 1);
    // Bound the number of marks even for a multi-hour session.
    const bins = Math.min(180, frames.length);
    const marks = Array.from({ length: bins }, (_, i) => {
      const group = frames.slice(Math.floor((i * frames.length) / bins), Math.floor(((i + 1) * frames.length) / bins));
      const mark = document.createElement("i");
      mark.className = group.find((f) => f.issue)?.tone ?? group.find((f) => f.tone !== "normal")?.tone ?? "normal";
      mark.style.height = `${mark.className === "normal" ? (group.some((f) => f.operation) ? 45 : 20) : 85}%`;
      return mark;
    });
    get(".marks").replaceChildren(...marks);
    seek(source.issueAt ? frames.findIndex((frame) => frame.issue && frame.at === source.issueAt) : 0);
  };
}
