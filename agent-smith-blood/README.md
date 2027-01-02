# Agent Smith in Blood

The checkout launcher and host adapters select the native executable when it is available. The [TypeScript app](../agent-smith-app/README.md) remains available as a fallback and reference. Both versions use `~/.config/agent-smith` unless you set `METRICS_DIR`. They share ingestion cursors, session IDs, costs, review decisions and loop history. Either implementation can migrate the database on first use.

If you used the earlier prototype, its separate `~/.config/agent-smith-blood` directory stays untouched. Set `METRICS_DIR` to that directory to revisit those records. No automatic merge takes place.

## Build and try it

Run these commands from the repository root. The build uses [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22), Clang 16+ on a 64-bit POSIX host, SQLite development headers and library with JSON support and Bun. The first build may fetch the locked Blood TOML package. The tests also use the repository's usual Bash, Bats, jq and sqlite3 tools.

```sh
make deps
make blood-build
./agent-smith --runtime
./agent-smith --version
./agent-smith demo --delay-ms 0 --no-watch --json
make blood-test
```

The build fetches the locked TOML dependency and embeds the dashboard, [shared rollup and review statements](../agent-smith-app/src/lib/storage-sql.ts), [reporting views](../scripts/lib/reporting-views.sql) and [host integrations](host-assets.ts). Run `make blood-build` once before invoking `blood test` directly in this directory. `make blood-package` creates a tarball of the executable and license plus a SHA-256 checksum in `agent-smith-blood/dist/`. The executable needs the system SQLite library.

The demo leaves a temporary project with reports and an offline dashboard. It simulates recommendations, applies two edits in that project and checks the saved files. It does not call a model or start Git or tmux.

### Compare a local log

```sh
bun agent-smith-blood/compare.ts --log /path/to/events.jsonl
```

The [comparison runner](compare.ts) copies the input once, duplicates that snapshot and starts each CLI twice with its own temporary home and metrics directory. It compares rollup counts, byte cursors, every event, session and daily aggregate, excluding generated ingestion times and absolute storage paths. It prints timings, peak RSS and counts. On a row mismatch it reports the table and row number without printing the telemetry. It removes the temporary databases and logs on exit. Allow room for two copies, both indexed databases and their journals.

The comparison reads JSONL only. Existing SQLite history, pending batches and transcript costs elsewhere on disk are outside that snapshot. A log previously drained by the shell rollup may be empty.

## Standalone integrations

Put the [release executable](../README.md#install-the-native-cli) in a stable location on your PATH. Run `agent-smith install` to prepare the host files and see the commands for connecting each host. Use `agent-smith install --json` to get the directory as `repoRoot`.

- Run `agent-smith install --tool codex` to set up the personal marketplace, `--tool pi` to update the package list or `--tool grok` to invoke Grok's trusted plugin installer.
- Run `agent-smith install --tool antigravity` to merge [native hooks](../antigravity/hooks.json) into `~/.gemini/config/hooks.json` for `agy`.
- For Claude Code, add the local marketplace and install its plugin. Link the Gemini extension or add the local OpenCode plugin path using the instructions printed by `install`.
- Each bundle lives under `~/.local/share/agent-smith/<version>-<digest>/` and links to the executable. Keep old directories until their registrations have been replaced. Use `agent-smith doctor` to check the current configuration.

`agent-smith upgrade` uses curl and tar to stage the latest GitHub release alongside the standalone executable. It checks the archive against the release SHA-256 file, verifies the reported executable version and swaps the files atomically. Bundle setup failure restores the previous executable. Host failures leave the new CLI installed, report the affected hosts and return a nonzero exit status. Retry with `agent-smith upgrade --repair`. Only `up` dashboards in the selected telemetry directory are restarted. Restart temporary `open --live` sessions yourself.

Reconnection looks for local bundles linked to this executable. It recognizes Codex personal plugin links, Claude directory marketplaces with the plugin installed, linked Gemini extensions, Pi package entries, OpenCode plugin paths or the recognized local adapter, matching Antigravity hooks and a single local Grok registration. Grok changes require removing the old registration with `--keep-data` before installing the new path. The updater attempts to restore the old registration if installation fails. Linked Pi and OpenCode files must resolve inside your home directory. Checkouts, npm registrations and custom hook definitions require manual setup. Host CLIs may need network access during repair.

The generated Claude, Codex, Gemini, Antigravity and Grok hook commands call the executable directly. Pi and OpenCode run small adapters in their hosts. The standalone installation can refresh Pi and Grok schemas offline. Other schema sources can require curl, validation can use ajv and agent-backed workflows require the selected host CLI.

## Dashboard startup

Run `agent-smith up` to start the dashboard in the background and open it in your browser. Repeating the command opens the same dashboard. Use `--no-open` to print the link without launching a browser. Run `agent-smith down` to stop it. From a checkout, use `./agent-smith` after `make blood-build`.

Each `METRICS_DIR` has one listener on 127.0.0.1. The port and random private path are saved in `.dashboard-address` with owner-only permissions. Anyone with access to the URL on this machine can read the dashboard. To invalidate a bookmark or recover from a port conflict, stop the service and move that file aside before starting it again.

On macOS, `agent-smith up --login` also writes a per-user LaunchAgent for the current binary and telemetry directory. It starts the dashboard without opening the browser on subsequent logins. Plain `down` stops it for this session. Run `agent-smith down --login` before relocating the binary or switching the login job to a different directory. For other service managers, use `agent-smith up --foreground` to run the same listener without detaching or opening the browser.

Use `agent-smith open --live` for a temporary URL with optional tool, project and date filters. Both live modes refresh the historical report when matching events arrive. The browser polls once a second. The server groups report updates during bursts and skips database refreshes when no browser is polling.

Each live server keeps temporary SQLite summaries by session, project and day. A refresh recalculates sessions with new events, including late project assignments and out-of-order failures. Opening a replay reads only the selected session up to the published snapshot. Restarting the server rebuilds the summaries from `rollup.db`.

The native [monitor](dashboard_monitor.blood) keeps the last 2,048 display events. A channel expires with its last event. If that session returns, it gets a fresh channel number and can still inherit its original project. Project names and historical summaries use temporary SQLite tables on disk.

The server targets 1 MiB each for the main and temporary SQLite page caches. It keeps one snapshot up to 4 MiB in memory and stores larger snapshots in 64 KiB chunks in the temporary database. These budgets cover retained caches. Building a report, serving a response or replaying a large session can use additional memory.

Use `agent-smith open --days 7` to save a private HTML snapshot in the temporary directory and launch it with `open` on macOS or `xdg-open` on Linux. The snapshot includes its own replay data and remains available at the printed path. Remove it when finished. For a headless export, use `agent-smith dashboard --output activity.html`.

### Desktop notifications

Run `agent-smith up --notify --no-open` to receive alerts without opening a browser. Run `agent-smith up --no-notify --no-open` to turn them off. Both commands update an existing dashboard in place. Notifications start off by default. The dashboard remembers your choice per `METRICS_DIR` in `.dashboard-notify` across restarts, upgrades and login startup.

The persistent dashboard watches new events while the browser is closed. It skips history at startup. Temporary `open --live` dashboards stay silent, so opening extra tabs or filtered dashboards won't duplicate alerts. Use `agent-smith down` to stop the watcher.

| Signal | When to expect an alert |
| --- | --- |
| Session error or stop failure | Immediately, even if the host then reports a stop |
| Test failure loop | After 15 seconds without test recovery or a run boundary |
| Permission denials | After two denials for the same operation and project in two minutes, with 15 seconds for a grant or a run boundary |
| Possible stall | After a matching attempt and two identical failures or three failures of the same operation and recorded target in two minutes, followed by two quiet minutes |

The watcher groups simultaneous alerts, sends at most one notification every five seconds, and suppresses repeats of the same alert type on a channel for five minutes. The most recent 2,048 monitor events supply the evidence. Ordinary silence, single tool failures and context compactions stay quiet.

Alerts show the agent and short project name, which can appear on your lock screen. A temporary channel number replaces missing names, names over 40 bytes and names containing characters outside ASCII letters, digits, spaces, dots, hyphens and underscores. Grouped alerts summarize up to two incidents and count the rest.

| Example title | Notification text |
| --- | --- |
| Codex · agent-smith | Bash failed 3 times in 25s. No activity for 2m. Review Incidents in Agent Smith. |
| OpenCode · tubeless | 4 consecutive test runs failed. No recovery recorded. Review Incidents in Agent Smith. |

Recognized errors include rate limits, output limits, timeouts and authentication failures. Other session errors can show the last known tool outcome from the same project and run within two minutes. Commands, full paths, raw error text, session IDs and the dashboard URL stay off the notification. Open **Incidents** in the dashboard to review the recorded event and replay the session.

macOS uses `osascript`. Linux requires `notify-send` and a running desktop notification service. The helper must be on the dashboard process's `PATH`. OS notification permissions and focus settings can affect delivery. Use `agent-smith up --foreground --notify` with a stopped dashboard to see helper errors.

## Select a checkout runtime

```sh
./agent-smith --runtime
AGENT_SMITH_RUNTIME=typescript ./agent-smith paths --json
AGENT_SMITH_RUNTIME=blood ./agent-smith paths --json
```

The default `auto` mode prefers the checkout binary. Make commands build it when Blood is installed. The launcher and hooks never compile during startup. An absolute `AGENT_SMITH_BLOOD_BIN` selects a specific executable. Explicit `typescript` selection takes precedence. A missing explicitly requested binary fails CLI commands, while hooks keep collecting through their existing fallback. Failed native commands are never replayed automatically.

To try the whole collection path without touching your normal store, use a temporary metrics directory.

```sh
(
  export METRICS_DIR="$(mktemp -d)"
  printf '%s\n' '{"session_id":"example","cwd":"/tmp/demo"}' | bash hooks/session-start.sh
  ./agent-smith rollup --json
  make dashboard
)
```

The host must be using this checkout's adapters. Pi uses its extension to invoke the hooks. OpenCode requires the local plugin rebuilt with `make opencode-build`. Its TypeScript callbacks still translate host events and send metadata to Blood over stdin. Shell hooks retain their registration and dispatch code. Automatic analysis is disabled by default. When explicitly enabled, the hook checks the threshold under a lock before starting the report in the background. Automatic LLM runs can use the existing `run-agent-skill.sh` adapter.

**A temporary metrics directory isolates telemetry only.** Both versions use the host configuration files and `~/.config/agent-smith/schemas`. Schema refresh can use curl and validation can use ajv. Install commands change real host registrations. Test hooks can execute local tests. Analysis with `--llm`, improvement, loops and review approvals can invoke an agent, send context or change files. Use disposable homes, repositories and mock CLIs for experiments with these workflows, as the comparison suites do.

## What runs in Blood

| Area | Implementation |
| --- | --- |
| Telemetry | [Hooks](hook.blood), [event decoding and positional reads](events.blood), [watch](watch.blood), [demo](demo.blood) |
| Storage | [Migrations](database.blood), [transactional rollup](rollup.blood), [transcript usage and retry](costs.blood), [SQLite bindings](sqlite.blood) |
| Reporting | [Reports](report.blood), [dashboard queries and rendering](dashboard.blood), [legacy analysis](analysis.blood) |
| Hosts | [Detection](hosts.blood), [doctor](doctor.blood), [installers](install.blood), [schema validation and settings plans](schema.blood) |
| Automation | [Evidence and host commands](improve.blood), [loop](loop.blood), [review and recovery](review.blood) |

The CLI uses a small [C bridge](sqlite.c) to the system SQLite and POSIX APIs. Bun generates the shared offline browser UI and fonts [at build time](build-assets.ts). The executable runs without Bun, including HTML output and the demo. A checkout build uses the source integrations by default for `doctor` and `install-<tool>`. Use `doctor --repo-root PATH` to inspect a specific source tree or bundle.

A poll reads a fixed snapshot in 64 KiB blocks, keeping at most a block and the current record for framing. Only a newline advances the committed cursor. Shorter files restart at zero. Both writers use a connection-local SQLite trigger to maintain session and daily totals on event insertion. These updates commit with the cursor. The trigger never persists in the database. `rollup --drain` also claims complete logs and processes transcript costs. If a claim fails, the next run picks it up. A marker protects committed claims until cleanup. Both runtimes check file identity and hash up to 128 bytes at each end of the committed range. An unchanged legacy cursor is trusted once on upgrade. Use the same spelling of `METRICS_DIR` across invocations, since path aliases have separate rollup cursors. In-place rewrites matching both sampled regions and intermediate rotations between polls can still go undetected.

The first rollup upgrades older databases to schema version 2 in the same transaction as ingestion. The [shared schema](../agent-smith-app/src/lib/storage-sql.ts) combines the session and daily bucket indexes. Its `event_fields` view exposes the event identifiers, timestamp, project, kind, operation and failure call ID from the index. Dashboard details can still fetch the original JSON from `events`. The upgrade reads existing rows once and can increase database size. It preserves raw metadata, event IDs and log offsets.

## Validation and limits

`make blood-package-test` verifies the checksum and runs the extracted executable with a temporary home and an empty PATH. The [standalone checks](standalone-parity.ts) exercise repeated installation, host registrations, telemetry and refusal to follow a substituted directory.

`make blood-test` runs Blood tests, checks and lint, then compares the real executables using temporary data. The [report](dashboard-compare.ts), [live](live-parity.ts), [host](hosts-parity.ts) and [automation](automation-parity.ts) suites cover filtering, offline HTML, partial UTF-8, resume, simulated sessions, mock installs, settings redaction, approvals and recovery. It also runs the OpenCode, hook, schema and runtime selection tests. The host suites use mock agents and temporary installations. They do not validate live provider behavior.

Blood expects RFC 3339 timestamps. JavaScript accepts some additional dates and whitespace. JSON number serialization, Unicode clipping, terminal colors, analysis wording and generated demo artifacts can differ. Blood rejects backslash-separated automation targets, treats malformed agent output more strictly and omits malformed settings from prompts. Unicode filenames can sort differently across runtimes. Both check for previously blocked or stalled multi-action proposals on the same targets before retrying.

## SQLite benchmark

Run `make blood-bench` to print CSV. The table shows baseline medians from three paired trials before the shared aggregation trigger was introduced on an Apple M4 Pro with 48 GiB RAM, macOS 26.5.2 arm64, Bun 1.5.0 and Blood 0.0.22. Each trial starts with fresh databases and alternates which implementation runs first. Each measurement includes process startup through database close. Fixture creation and checks of event counts, session totals, daily totals and offsets happen outside the timed section. OS caches are left in place.

| Workload | TypeScript wall | Blood wall | TypeScript peak RSS | Blood peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Initial 128 MiB | 5,223 ms | 4,714 ms | 168.84 MiB | 89.50 MiB |
| Append 8 MiB | 1,122 ms | 848 ms | 113.89 MiB | 53.59 MiB |
| No new bytes at 136 MiB | 57.85 ms | 7.67 ms | 39.86 MiB | 3.41 MiB |

Both readers seek and stream into SQLite. These numbers include the different runtimes and SQLite libraries. The repeated [synthetic block](../agent-smith-app/benchmarks/telemetry/fixture.ts) reuses session IDs, so a log with many distinct sessions can behave differently. The [reader-only experiment](../agent-smith-app/benchmarks/telemetry/README.md) isolates decoding and I/O.
