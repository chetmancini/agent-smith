import type { ReplayStep } from "./model";

interface ReplayWindow {
  project?: string;
  from?: string;
  // Issues are displayed newest first. Event timestamps need not be unique.
  issueFromEnd?: number;
  // One-based position in the unfiltered, deduplicated session tape.
  step?: number;
  trigger?: ReplayStep;
}

// Embedded in HTML. Never infer success from silence, a stop, or a later call.
export function replayFrames(steps: ReplayStep[], issues: ReadonlySet<string>, view: ReplayWindow = {}) {
  const failed = new Set<string>();
  const positions: number[] = [];
  let anchor = -1;
  let visible = 0;
  const frames = steps
    .filter(([at, project], index) => {
      if ((view.project && project !== view.project) || (view.from && at < view.from)) return false;
      if (view.step === index + 1) anchor = visible;
      visible++;
      return true;
    })
    .map(([at, project, kind, operation], index) => {
      const target = view.trigger;
      if (
        target &&
        kind === target[2] &&
        operation === target[3] &&
        (project ?? "") === (target[1] ?? "") &&
        Date.parse(at) === Date.parse(target[0])
      )
        anchor = index;
      const key = JSON.stringify([project, operation]);
      const issue = issues.has(kind);
      if (issue) positions.push(index);
      const retry = kind === "tool_attempt" && !!operation && failed.delete(key);
      if (operation && (kind === "tool_failure" || kind === "command_failure")) failed.add(key);
      if (kind === "tool_success") failed.delete(key);
      const recovery = kind === "test_recovered" || kind === "tool_success";
      const tone = issue ? "fault" : retry ? "retry" : recovery ? "recovery" : "normal";
      const label = retry
        ? "Possible retry"
        : kind === "test_recovered"
          ? "Tests passed after loop"
          : kind === "tool_success"
            ? "Tool succeeded"
            : kind.replaceAll("_", " ");
      return { at, project, label, operation, tone, issue };
    });
  const start =
    view.trigger || view.step !== undefined
      ? anchor
      : view.issueFromEnd === undefined
        ? 0
        : (positions.at(-1 - view.issueFromEnd) ?? 0);
  return { frames, start, count: positions.length };
}

type LiveSource =
  | { kind: "channel"; channel: number; instance: string; sequence: number; buffer: ReplayStep[] }
  | { kind: "session"; session: number; generated: string };
type ReplayRequest = ReplayWindow & {
  title: string;
  source: LiveSource | { kind: "offline"; steps: ReplayStep[] };
};
type Tape = { steps: ReplayStep[]; buffered?: boolean } | { error: string };

// Only live dashboards embed this transport. Use a single frozen source when
// the report trails the monitor, even if the latest arrival has an older date.
export async function loadReplay(
  source: LiveSource,
  signal: AbortSignal,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<Tape> {
  try {
    const response = await request("replay", {
      headers:
        source.kind === "channel"
          ? { "X-Smith-Channel": String(source.channel), "X-Smith-Instance": source.instance }
          : { "X-Smith-Session": String(source.session), "X-Smith-Snapshot": source.generated },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (source.kind === "session" && response.status === 409)
      return { error: "The report changed. Close replay and select the session again." };
    if (!response.ok) throw Error("Replay unavailable");
    if (source.kind === "channel") {
      const revision = Number(response.headers.get("X-Smith-Revision"));
      if (!Number.isSafeInteger(revision) || revision < source.sequence)
        return { steps: source.buffer, buffered: true };
    }
    const steps: unknown = await response.json();
    const valid = (step: unknown): step is ReplayStep =>
      Array.isArray(step) &&
      step.length === 4 &&
      step.every((v, i) => typeof v === "string" || (i === 1 && v === null));
    if (!Array.isArray(steps) || !steps.length || !steps.every(valid)) throw Error("Invalid replay");
    return { steps };
  } catch {
    if (source.kind === "channel") return { steps: source.buffer, buffered: true };
    return { error: "Replay unavailable. Check the dashboard connection and try again." };
  }
}

// One frozen tape per open dialog. A fresh live snapshot can renumber sessions.
export function createReplay(prepare: typeof replayFrames, issues: ReadonlySet<string>, load?: typeof loadReplay) {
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
  let frames: ReturnType<typeof prepare>["frames"] = [];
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
  function reset() {
    request?.abort();
    pause();
    frames = [];
    rows.replaceChildren();
  }
  dialog.onclose = () => {
    if (!dialog.open) reset();
  };
  return async ({ title, source, ...view }: ReplayRequest) => {
    if (dialog.open) return;
    reset();
    get("#replay-title").textContent = title;
    get(".deck").hidden = true;
    status.hidden = false;
    status.textContent = "Loading recorded events…";
    dialog.showModal();
    const controller = new AbortController();
    request = controller;
    const tape = source.kind === "offline" ? source : await load?.(source, controller.signal);
    if (controller.signal.aborted || !dialog.open) return;
    if (!tape || "error" in tape) {
      status.textContent = tape?.error ?? "Replay unavailable.";
      return;
    }
    let prepared = prepare(tape.steps, issues, view);
    let buffered = "buffered" in tape && tape.buffered;
    // A rolled-up session may have clipped or deduplicated the trigger.
    if (prepared.start < 0 && source.kind === "channel") {
      prepared = prepare(source.buffer, issues, view);
      buffered = true;
    }
    if (buffered) get("#replay-title").textContent = `${title} · Live buffer`;
    frames = prepared.frames;
    if (!frames.length || prepared.start < 0) {
      status.textContent = "No events recorded in this view.";
      return;
    }
    status.hidden = true;
    get(".deck").hidden = false;
    const { count } = prepared;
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
    seek(prepared.start);
  };
}
