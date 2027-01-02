# Agent Smith App

This is the standalone TypeScript CLI and reference implementation. The [Blood CLI](../agent-smith-blood/README.md) is the checkout default after building. Run `AGENT_SMITH_RUNTIME=typescript ./agent-smith report` from the repository root to select this implementation. Both versions use the same metrics directory.

This package is intentionally separate from the OpenCode plugin so the core
telemetry, rollup, report, and watch surfaces can evolve without dragging the
plugin packaging model or shell hook contracts along with them.

## Distribution

Install the published CLI with Bun or npm:

```bash
bun add --global agent-smith-app
# or
npm install --global agent-smith-app

agent-smith doctor
```

The published package runs through Bun, so Bun `>=1.3.0` must be installed on
the target machine. If you want a self-contained executable that does not
require Bun, build one locally:

```bash
bun run build:compile
./dist/agent-smith doctor
```

## Commands

```bash
bun run src/cli.ts emit session_start --tool codex --session-id abc123 --metadata '{"cwd":"/tmp/project"}'
bun run src/cli.ts rollup
bun run src/cli.ts report
bun run src/cli.ts open
bun run src/cli.ts dashboard --output activity.html
bun run src/cli.ts improve --tool all --sessions 50 --format json
bun run src/cli.ts loop --tool codex --repo-root /path/to/site --project site --iterations 2
bun run src/cli.ts watch
bun run src/cli.ts demo
bun run src/cli.ts watch --tail 500
bun run src/cli.ts watch --view events --tail 20
bun run src/cli.ts doctor
bun run src/cli.ts paths
```

For package validation before publishing:

```bash
bun run build
bun run pack:check
```

See the [JSONL reader benchmark](benchmarks/telemetry/README.md) for the optional Blood prototype and TypeScript comparison.

## Current Scope

- `emit`: append typed JSONL events
- `rollup`: ingest JSONL into SQLite with incremental byte offsets
- `report`: summarize the SQLite store with operator-focused health, active sessions, hotspots, and recent failures
- `open` launches the interactive dashboard in your default browser.
- `dashboard` shows activity trends, issues, and recorded fix outcomes in the terminal, JSON, or offline HTML.
- `improve`: assemble telemetry plus schema/config evidence and ask the active agent for structured recommendations
- `review` lists deferred actions and lets you inspect, approve, dismiss or reopen one by ID.
- `loop`: run bounded analysis -> apply -> evaluate iterations using the active agent, auto-applying only actions marked safe unless you opt into unsafe actions
- `watch`: launch a multi-pane TUI by default on a real terminal, with session/event text fallbacks for scripts
- `demo`: run an isolated full-loop sandbox that simulates Claude fixing a tiny todo app, emits tool-call telemetry, writes reports, drives the loop, and keeps the watch open until `q`; inside tmux it opens a side pane for the `Claude Working` log and otherwise falls back to an embedded pane
- `doctor`: verify Claude, Gemini, Codex, OpenCode, Pi, Grok, and Antigravity CLI integration state when their binaries are installed

## Live watch

Run `agent-smith watch` in a terminal. The trace shows events per minute for the last 15 minutes. The session meter splits sessions into active (green), needs attention (yellow) and finished (cyan). A session with an alert counts only in the yellow segment, even when active. Press **R** to reload history or **Q** or **Esc** to quit.

## Activity dashboard

Run `agent-smith open --live` to watch local agents in your browser until you press Ctrl+C. Select a session to isolate its event tape. The historical report refreshes as matching events arrive, with updates grouped about five seconds apart during busy periods. A session-specific issue view stays pinned to its snapshot until you leave it. Keep the loopback URL private.

For a persistent address and background startup, use [`agent-smith up` in the native CLI](../agent-smith-blood/README.md#dashboard-startup).

The monitor polls once per second and keeps the latest 2,048 matching events. A session appears active for two minutes after an event unless it stops or ends. A quiet agent may still be working. The header shows events per second over the last minute, scoped to the selected session when you choose one. Each row covers 15 minutes in ten-second intervals. Hover over a row or tape entry to trace its connections on wide screens. New events pulse along these paths unless your system requests reduced motion. Channel numbers belong to the current monitor, independently of snapshot session numbers. **CAM** toggles decorative artwork behind the event tape. **CRT** toggles screen texture and glow.

Use `open --live` with `--tool` and `--project` to restrict both sections. With `--days N`, the monitor starts at midnight UTC N−1 days before launch. The historical report uses its existing window anchored to the latest recorded date. Browser filters apply to the historical report only.

Run `agent-smith open` from any directory. Each run opens a fresh snapshot in your default browser and prints the path to the private HTML file in the system temporary directory. If the browser can't launch, open the printed path manually. Use `dashboard --output` to save a permanent copy.

```bash
agent-smith open
agent-smith open --tool claude --project site --days 7
agent-smith dashboard
agent-smith dashboard --output activity.html
agent-smith dashboard --tool claude --project site --days 30 --format json
agent-smith report --format html > overview.html
```

Open the HTML file locally. Both typefaces and the charts are embedded in the file. Press **1–5** to switch between Overview, Issues, Fixes, Sessions and Coverage. Select an agent or project to filter all views. Press **Esc** to reset browser filters.

Switch the activity trace between sessions, tool calls and issues. Move over the plot, drag on a touch screen or focus the chart and use the arrow keys to inspect a period. The amber marker starts at the peak. In **Sessions**, click an issue count to open the matching issues. **Fixes** shows each recorded improvement attempt, including blocked and partial outcomes. Print the selected view or save it as a PDF from the browser.

- The CLI ingests queued events before taking a snapshot. It needs no model, network connection or web server. Generate another report to see later activity.
- `--days N` counts UTC calendar days ending on the newest matching event or fix. Browser date filters stay anchored to the snapshot. Sessions count once overall and once per period in which they had activity. Projects use directory basenames.
- Tool calls count recorded attempts. Issues include failures, permission denials and repeated test failures. A tool and command failure with the same call ID in one session and project count once. Clarifications and compactions appear separately. Capture varies by host.
- A resolved fix is an attempt accepted by the loop evaluator. For edits with a tracked signal, **Fixes** also compares the share of sessions with failures, permission denials, clarifications, context compression or test loops, depending on what the recommendation targeted.
- Each comparison uses the same agent and project (the explicit project filter or the repository basename) within the visible 14 days on either side of the recorded attempt. It counts each session once and excludes sessions spanning the edit, the comparison window or the selected date range. Partial sessions still appear in the activity totals. Fewer than five sessions on either side yields **insufficient data**. An empty sample has a null rate in JSON. New activity can change these results. A lower rate alone cannot establish that an edit caused the change. Older attempts without a signal remain unmeasured.
- Usage shows input and output tokens and estimated USD cost where session totals exist. It excludes sessions spanning multiple projects or starting before the selected window. Run the shell rollup to update transcript costs.
- `--output FILE` creates a new private file and defaults to HTML. Use `--format text|json|html` to choose a format. Existing files are left intact.

Reports include project names, tools, timestamps and recommendation titles. Session numbers are local to the snapshot. By default the CLI omits commands, prompt text, raw errors and evaluation summaries. `--include-details` adds short issue and fix excerpts that may contain sensitive data. Browser filters only change what is visible. Use CLI filters to limit what goes into a file before sharing it.

### Live incidents

The monitor shows the latest warning per channel. Select its **Replay** button to open the triggering event without changing the pinned channel. Detection runs locally over the monitor buffer, within a single session, project and run.

- **Struggling** flags three failed calls in two minutes. Two failures are enough when the operation, recorded target and error evidence match. A tool failure and command failure with the same call ID count once. Two permission denials for the same operation or two completed compactions in two minutes also trigger a warning.
- A test failure loop, session error or stop failure triggers an immediate warning. A stop normally ends live warnings. An explicit error remains visible for two minutes even when the host immediately reports a stop.
- **Stalled?** means the monitor saw a tool attempt, then a failure burst or test loop, followed by at least two quiet minutes. The agent might still be working. This warning expires after 15 minutes. Silence alone leaves a channel **Idle**.

Expand **Recovery watch** to see unresolved and recovered incidents, possible retries and elapsed time since the first failure. Select a row to replay the triggering event. The list shows up to 20 incidents, unresolved first, from the current run of each channel within the last 15 minutes and the 2,048-event buffer. Compaction warnings expire without a recovery record.

A matching tool success, test recovery or permission grant closes the corresponding incident. Every affected target in a mixed burst needs a success. OpenCode reports a successful Bash retry when the same command and working directory produce an explicit zero exit after a recorded failure. The live feed uses opaque numbers to compare commands, paths, errors and call IDs. Some hosts omit targets or successful calls. **Unresolved** means the monitor has no matching recovery evidence. A retry, quiet period or stop alone cannot establish success.

### Incident history

Open **Incidents** in the live dashboard or press **6**. Filter by agent, project, period or outcome. Select ▶ beside a session to jump to the event that triggered the incident, even when several events share a timestamp.

**Failure patterns** ranks incidents by the number of distinct sessions affected, then by incident count. Each row groups one agent and project by incident type and, when known, operation. A burst involving several operations stays together. Select a pattern to filter the log, then choose a session to replay it. Select the same pattern again to clear the filter.

- **Affected sessions** compares sessions with that pattern to all sessions for the same agent and project in the selected period. Repeated incidents and sessions spanning several days count once toward that share.
- **Median recovery** measures the time from the first failure in each recovered incident to the matching success, grant or test recovery. A dash indicates no recorded evidence. Hosts differ in which successes and retries they report.
- **Outcome** filters the log only. The pattern summary covers the whole selected agent, project and period. Compaction advisories appear only in the log.

The dashboard reconstructs incidents on demand from the local rollup. History survives dashboard restarts and includes older runs beyond the live buffer. It covers the events retained in the selected report window. Removing those records also removes their history. Saved HTML reports retain session replay and the issue log. The Incidents tab requires the live dashboard.

- **Recovered** shows the elapsed time from the first recorded failure to matching recovery evidence in the same run.
- **Unresolved** means there was no matching recovery in scope. The agent may have finished, stopped or continued in another run.
- **Advisory** groups repeated context compactions. These have no recovery signal.

### Session replay

Select an agent in the monitor and choose **Replay**. For older sessions, open **Sessions** and choose a numbered ▶ button. Choose the session number beside an issue in **Issues** to start at that exact event. Drag the timeline or use the arrow keys to step through the frozen recording. **Play** advances by event, skipping idle time. The speed selector sets events per second. **Next issue** cycles through failures and denials. Press **Esc** to return to the dashboard.

- **Possible retry** marks the next recorded attempt with the same tool and project after a failure. The command may differ. A subsequent attempt alone cannot establish success.
- **Tests passed after loop** marks the first passing post-edit test run after three or more consecutive failures in a session. The hook records the previous failure count. The passing run may cover a different file or test. Older logs have no recovery markers.
- **Live buffer** means the latest report is behind, unavailable or missing the incident trigger. Replay uses the selected channel’s share of the last 2,048 monitor events. Open it again after the next refresh for the stored history, which merges paired command and tool failures by call ID.

The Sessions table respects browser filters. The live monitor uses the scope chosen at launch. Live dashboards request one session when you open replay. Saved HTML includes the scoped timelines for offline playback. Each step contains a timestamp, project label, event type and optional tool name. Replay never runs the recorded tools.

### Telemetry coverage

Codex records Bash attempts through `PreToolUse`. OpenCode records attempts when the SDK invokes `tool.execute.before`. Adapters that only forward completed calls cannot report attempts. Neither of these attempt hooks records tool arguments.

Open **Coverage** in an offline report or run `agent-smith dashboard --tool codex` for a single host. The table compares the events recorded in the selected sessions with the default hooks and plugins in this version. Run `agent-smith doctor` to check the local installation.

| Mark | Meaning |
| --- | --- |
| `0` | The integration supports the metric and no events were recorded. |
| `—` | The shipped integration does not collect this metric. |
| `†` | Collection depends on the tool or a compatible transcript. See the notes below the table. |
| `?` | The host is unknown and no event was recorded. |
| `*` | The count includes events outside default coverage, for example from older or custom hooks. |
| `n/a` | Only fix history matches this host. No sessions are in scope. |

A single failed shell call can appear under both command and tool failures. The issue log deduplicates these events by call ID within a session and project. Permission requests and decisions count separately. Fix comparisons for unavailable or unknown signals keep the observed counts and omit rates.

In `dashboard --format json`, each `coverage` row identifies a metric by `key`. Each host has a `support` value, an optional `note` and a `count`. A null count indicates missing coverage or no sessions. A numeric zero indicates no recorded events for a supported metric. Existing activity totals still count the recorded events.

## Reviewing and applying changes

`improve` and `loop` accept one agent or `--tool all` for sequential runs across installed CLIs. The latter returns `reports`, `skipped` and `errors` in JSON mode. Each host gets its own recent sessions, settings evidence and history. With no matching sessions, the CLI skips schema downloads and model calls.

Use `--sessions` to change the 50-session window and `--limit` to change the five-example limit. `--project` filters evidence by directory basename. `--repo-root` sets the agent working directory, defaulting to the caller's directory. `--refresh-schema` refreshes once per host. `--include-settings` adds a redacted settings snapshot. Telemetry examples may contain sensitive text even with settings omitted.

`loop` requests one safe Markdown prompt or workflow change per iteration and checks for actual target changes. It lists deferred actions for review. `--include-unsafe` allows additional repository-local targets. The agent runs with its host's permissions. Review the resulting diff and validation output.

### Review queue

Each deferred action gets a local review ID. Use the same repository root and metrics directory as the loop. The default list includes pending, stale and in-progress proposals for all hosts in that repository. Pass `--tool codex` to narrow it or `--format json` for structured output.

```bash
agent-smith review list --repo-root /path/to/site
agent-smith review show 12 --repo-root /path/to/site
agent-smith review dismiss 12 --repo-root /path/to/site
agent-smith review list --all --repo-root /path/to/site
agent-smith review reopen 12 --repo-root /path/to/site
agent-smith review approve 12 --repo-root /path/to/site
```

**Approve runs the original host immediately.** It applies just the selected action, checks the target changes and reported validation, then asks for evaluation when files changed and checks did not fail. It records the outcome in loop history. It never starts another iteration. Inspect the diff afterward. Listing, showing, dismissing and reopening do not invoke an agent.

- Matching actions on unchanged files reuse their review IDs within the same repository, host and project, even if the agent changes the recommendation ID. A dismissal stays in effect for that version. Reopen a dismissed, blocked or unchanged (`no_changes`) action to reconsider it.
- A proposal becomes stale after 30 days, when a newer version replaces it, or when a target is created, removed, edited or replaced with a symlink. Run the loop for a fresh proposal. Actions without eligible local targets are available for manual review only.
- The private local SQLite database retains the proposed action, rationale, evidence and target digests. Review text and JSON can contain sensitive information. The offline dashboard excludes queue contents.

#### Recover an interrupted approval

If an approval stays in `applying` after a crash, run `agent-smith review show 12` with the affected ID. Confirm that the host agent has stopped and inspect the working tree for partial edits, including new files. Then run `agent-smith review recover 12 --inspected` on the original machine.

Recovery checks that the recorded CLI process has exited and moves the action to `blocked` without running the agent. It refuses recovery if it cannot verify the owner, including for claims recorded before ownership tracking. Use `review reopen 12` to retry an unchanged proposal. If the targets changed, run the loop for a fresh proposal.
