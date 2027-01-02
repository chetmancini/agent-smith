# Agent Smith

> "Never send a human to do a machine's job." Agent Smith, *The Matrix* (1999)
>
> [Clip on YouTube](https://www.youtube.com/watch?v=dJ4Bt2xtE9Q)
>
> ![Agent Smith poster](https://github.com/user-attachments/assets/401bb432-7be5-441a-8617-c1d1d2e52fde)

Agent configuration is hard, fragile, and always changing. Agent Smith outsources that tuning work to your agent: it gathers empirical data from watching real sessions and recommends concrete changes to prompts, settings, and workflow.

Get a feedback loop based on how Claude Code, Codex, Gemini CLI, OpenCode, Pi, Grok, or Antigravity CLI actually behave on your real work instead of guessing what might help.

Agent Smith:

- Collects hook and plugin telemetry from supported hosts
- Pulls the latest configuration schemas
- Emits events to a user-level SQLite database
- Generates agent-backed analysis reports by agent or project
- Helps apply safe config improvements and surfaces larger changes for review

## Install the native CLI

Choose a [GitHub release](https://github.com/chetmancini/agent-smith/releases) with native archives. Download `agent-smith-<version>-<platform>.tar.gz` and its matching `.sha256` file into an empty directory. Use `Darwin-arm64` for Apple silicon, `Linux-x86_64` for Intel or AMD Linux, or `Linux-aarch64` for ARM64 Linux. The executable uses the system SQLite library.

From that directory, verify the archive and install the binary on your PATH.

```sh
(
  set -e
  shasum -a 256 -c agent-smith-*.tar.gz.sha256
  tar -xzf agent-smith-*.tar.gz agent-smith
  mkdir -p "$HOME/.local/bin"
  install -m 755 agent-smith "$HOME/.local/bin/agent-smith"
)
export PATH="$HOME/.local/bin:$PATH"
agent-smith --runtime
agent-smith install
```

`agent-smith install` prepares the bundled integrations and prints the steps for all seven hosts. It leaves your host settings alone. Choose a host to connect, for example `agent-smith install --tool pi`. Codex, Grok and Antigravity also accept `--tool`. For Claude Code, Gemini CLI and OpenCode, follow the printed instructions. Restart the host and run `agent-smith doctor` to check its registration.

### Upgrade the standalone CLI

Run `agent-smith upgrade --check` to preview the latest stable release. Run `agent-smith upgrade` to download it, verify the archive, replace the executable in place and reconnect [managed integrations](agent-smith-blood/README.md#standalone-integrations). A running `agent-smith up` dashboard restarts at its existing address. A stopped dashboard stays stopped. Telemetry stays in `~/.config/agent-smith` or `METRICS_DIR`.

Run `agent-smith upgrade --repair` to retry host setup with the installed version. Start fresh agent sessions and review any hook approvals. For older releases without `upgrade`, install the new executable at the same path first, then run `upgrade --repair`.

## Run from a checkout

[Blood](agent-smith-blood/README.md) is the default CLI after building. Install [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22), Clang 16 or later, SQLite development headers and Bun. From the repository root run

```sh
make deps
make build
./agent-smith --runtime
./agent-smith report
```

The launcher, checkout hooks and local OpenCode plugin prefer the built executable. On a machine without a build they keep using the existing TypeScript and shell implementations. To switch back for a session, set `AGENT_SMITH_RUNTIME=typescript`. Both runtimes resume the same log and SQLite history in `~/.config/agent-smith` or `METRICS_DIR`. Use [isolated replay](agent-smith-blood/README.md#compare-a-local-log) for side-by-side tests.

## Activity dashboard

Run `agent-smith up` to open the live dashboard. The native CLI starts it in the background and prints a private loopback URL. Bookmark it or run `agent-smith up` again to reopen the same dashboard. Select a session to isolate its event tape. Amber [live incidents](agent-smith-app/README.md#live-incidents) flag repeated failures, session errors, permission denials and compactions. Expand **Recovery watch** for possible retries, elapsed time and unresolved incidents. Open [**Incidents**](agent-smith-app/README.md#incident-history) to compare recurring failure patterns, check median recovery times and replay the triggering events. Choose **Replay** on a warning to jump to the triggering event. Historical totals refresh as new events arrive.

- `agent-smith up --no-open` starts the dashboard without opening a browser.
- `agent-smith up --notify` enables [desktop notifications](agent-smith-blood/README.md#desktop-notifications) on macOS and Linux, even with the browser closed. Alerts can show project names on your lock screen. Use `agent-smith up --no-notify` to turn them off.
- `agent-smith down` stops it. Your bookmark works again after the next start.
- On macOS, `agent-smith up --login` also enables startup at login. Use `agent-smith down --login` to stop it and disable login startup.
- For a temporary, filtered dashboard, use `agent-smith open --live --tool codex` and press Ctrl+C to stop it.

Expand **Telemetry health** under the live monitor to check registration, the latest event and tool call in UTC, and how many supported hook types have fired. It follows the scope passed to the dashboard at startup and refreshes every 30 seconds while open. Run `agent-smith health` or `agent-smith health --json` for all local history. A quiet host can be registered correctly. For example, a failure hook only fires if a call fails. Use `agent-smith doctor` for setup details and Codex `/hooks` to review pending approvals.

Select an agent in the live monitor and choose **Replay**, or click a session number under **Sessions** in a live or saved dashboard. Scrub through recorded events, jump to the next issue or play at up to eight events per second. See [session replay](agent-smith-app/README.md#session-replay) for what the timeline can tell you.

Keep the URL private. Each telemetry directory gets its own address. See [dashboard startup](agent-smith-blood/README.md#dashboard-startup) for service managers and troubleshooting.

Run `agent-smith open` from any directory to open a fresh dashboard in your default browser. Use `agent-smith open --days 7` for the last week of activity. The native CLI writes a private HTML file and prints its path even if the browser launcher fails.

From this checkout, run `make dashboard` for a terminal summary or save an interactive report for later.

```bash
make dashboard APP_ARGS='--output activity.html'
make dashboard TOOL=claude APP_ARGS='--days 30 --project site'
```

The [CLI dashboard](agent-smith-app/README.md#activity-dashboard) shows session volume, tool calls, recurring issues and improvement attempts. Choose a project, inspect the affected sessions and compare the share of sessions with the targeted problem before and after each measured change. Open **Coverage** to see which events each agent can record and where a zero means no events were recorded. Reports work offline without calling a model. The demo also writes a sample dashboard.

## Improvement loop

After building, start with a local report or a review before requesting edits.

```bash
./agent-smith report
make improve TOOL=all
make loop TOOL=codex SESSIONS=25 APP_ARGS='--repo-root /path/to/site --project site --iterations 2'
```

- `report` summarizes local telemetry without calling a model.
- `improve` asks the selected CLI to review telemetry and schema checks. It requests recommendations only.
- `loop` analyzes, applies one eligible recommendation, and evaluates the result. It runs up to three iterations per host. Use `make improve` or its alias `make agent-loop` for a review without edits.
- Set `TOOL` to `claude`, `gemini`, `codex`, `opencode`, `pi`, `grok`, or `antigravity`. For `improve` and `loop`, `TOOL=all` runs installed CLIs sequentially with separate evidence and history. Each CLI may incur usage charges. Empty histories skip model calls.

The target directory defaults to the working directory. Use `--repo-root PATH` to choose where agents inspect local config and make edits. The independent `--project NAME` filter selects telemetry by directory basename. Without it, evidence covers the host's most recent 50 sessions across projects. `SESSIONS` changes this window and `--limit` controls the number of examples.

The default loop selects only Markdown prompt or workflow edits marked safe with explicit targets inside the repository. It saves deferred actions in the [review queue](agent-smith-app/README.md#review-queue). Run `make review` to list them or `make review APP_ARGS='show 12'` to inspect an ID. Use the same `--repo-root` as the loop. Approving an ID immediately runs its host agent. `--include-unsafe` opts into additional local edits. Agent Smith checks target contents before and after applying changes and stops on reported validation failures. A blocked loop exits with a nonzero status and stops subsequent agents. The host CLI still controls filesystem access. Review your working tree after each run.

The selected model receives examples such as commands, errors and prompt snippets, plus config paths, key names and validation status. Config values are omitted unless you pass `--include-settings`, which masks common secret-bearing keys. Review sensitive telemetry before using an agent-backed command.

For a simulated run with isolated data and no model calls, run `make demo APP_ARGS='--no-watch'`.

## Installation

Use the following instructions for source installations. The [native CLI](#install-the-native-cli) bundles its own host files and runs local reports without Bun.

### Prerequisites

- Bun `>=1.3.0`
- `jq`
- `sqlite3`
- `python3`

### Claude Code

```bash
claude plugins marketplace add chetmancini/agent-smith
claude plugins install agent-smith@agent-smith
```

### Codex

Install from a local clone:

```bash
./agent-smith install-codex
```

Or:

```bash
make codex-install
```

Then:

1. Restart Codex.
2. Open the Plugin Directory.
3. Choose your personal marketplace.
4. Install `Agent Smith`.
5. Review the plugin hooks using `/hooks`, then run `make app-doctor`.

The installer enables `features.hooks = true`, links the plugin into `~/.codex/plugins/agent-smith`, and configures the personal marketplace entry. The plugin and checkout share [`.codex/hooks.json`](.codex/hooks.json). When working in this checkout, enable only one copy to avoid duplicate events. [Codex requires review](https://developers.openai.com/codex/hooks) when a hook or bundled script changes.

### Antigravity CLI

Use `agent-smith install --tool antigravity` with the standalone binary. From a checkout, run `make antigravity-install` to build and register the native executable. Start a new `agy` session, then check the registration and activity.

```bash
agent-smith doctor
agent-smith report --tool antigravity
agent-smith dashboard --tool antigravity
```

The installer manages the `agent-smith` entry in [Antigravity’s user hooks](https://antigravity.google/docs/hooks/?tab=cli) at `~/.gemini/config/hooks.json`. It preserves other integrations. Remove that entry to disconnect. The hooks record conversation starts, turn stops, selected tool attempts, runtime errors and nonzero shell exits. Shell failures count as tool failures. Prompts, commands, tool output and transcripts stay out of these events.

Agent Smith detects `agy` separately from Gemini CLI and validates `~/.gemini/antigravity-cli/settings.json` against [Google’s settings schema](https://antigravity.google/schemas/v1/settings.json). Analysis and evaluation use plan mode. The apply phase of `loop` uses accept-edits mode.

### Gemini CLI

Gemini currently ships as a local-checkout hook extension:

```bash
gemini extensions link ./gemini-extension
```

This reuses the shared repo-root shell hooks and scripts.

### OpenCode

If you already use the local OpenCode adapter at `~/.config/opencode/plugins/agent-smith/index.js`, run `agent-smith doctor` before adding another registration. It recognizes the adapter that imports the current installation’s bundled plugin. It checks the file without running it.

Add Agent Smith to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["agent-smith-opencode"]
}
```

For a local checkout instead of the published package:

```json
{
  "plugin": ["./path/to/agent-smith/opencode-plugin"]
}
```

### Pi

Install from a local clone:

```bash
./agent-smith install-pi
```

Or:

```bash
make pi-install
```

Then:

1. Start a new Pi session.
2. Run `make app-doctor`.

The installer adds this checkout to `~/.pi/agent/settings.json` so Pi can discover Agent Smith from any working directory. The installed package exposes:

- `.pi/extensions/agent-smith/index.ts` for telemetry and slash-command aliases
- `commands/` as prompt templates
- `skills/` as Agent Skills

### Grok

Grok uses a plugin + project `.grok/` files for hooks (telemetry) and skills (analysis commands).

Install from a local clone:

```bash
./agent-smith install-grok
```

Or:

```bash
make grok-install
```

Then:

1. Start (or restart) Grok sessions.
2. If hooks from this checkout are encountered for the first time, approve the trust prompt (or run `/hooks-trust` / use the hooks modal).
3. Run `make app-doctor`.

The installer runs `grok plugin install ./grok-plugin --trust` (or prints the equivalent if the `grok` binary is not on PATH). This registers:

- Hooks under the plugin for `grok`-scoped session/tool events (reusing the shared shell emitters).
- Bundled skills for `/analyze-config`, `/upgrade-settings`, etc. (also available via project `.grok/skills/` when your working directory is inside this checkout).

The repo also provides `.grok/hooks/hooks.json` and `.grok/skills/` directly for pure project-scoped use (no plugin registration required when `cwd` is the agent-smith tree).

## Comparison Matrix

### Workflow Surface

| Surface | Claude Code | Gemini CLI | Codex | OpenCode | Pi | Grok | Antigravity CLI |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Install path in this repo | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `agent-smith doctor` coverage | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Slash commands | ✓ |  | ✓ | ✓ | ✓ | (skills) |  |
| Shared shell commands | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

### Telemetry Surface

| Feature | Claude Code | Gemini CLI | Codex | OpenCode | Pi | Grok | Antigravity CLI |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Session lifecycle | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Bash failure tracking | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | Tool failures |
| Vague prompt guidance | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  |
| Rollup and analysis | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Schema validation | ✓ | ✓ | ✓ | ✓ | ✓ | (stub) | ✓ |
| Tool attempts | Selected | Selected | Bash | SDK before hook | Selected | Selected | Selected |
| Tool failures | ✓ | Shell | Bash | ✓ | Bash, edit, write | ✓ | Runtime and shell |
| Permission requests | ✓ | ✓ |  |  |  |  |  |
| Permission denials |  |  |  | ✓ |  |  |  |
| Permission grants |  |  |  | ✓ |  |  |  |
| Session errors |  |  |  | ✓ |  |  |  |
| File-edited telemetry |  |  |  | ✓ |  |  |  |
| Context compression |  | ✓ | ✓ | ✓ | ✓ | ✓ (PreCompact) |  |
| Edit-triggered test-loop detection | ✓ | ✓ |  | ✓ | ✓ | ✓ |  |
| Subagent lifecycle | ✓ |  | ✓ |  |  | ✓ |  |

Blank cells indicate events that the shipped integration does not register. Selected tools vary by host. See the [dashboard coverage guide](agent-smith-app/README.md#telemetry-coverage) for the limits and the meaning of each symbol.

The Codex hooks capture session and subagent lifecycle, compaction, vague prompts, Bash attempts and Bash failures. Gemini is supported for install, doctor, and the shared shell workflow through the hook extension, but slash-command parity is still pending. OpenCode reaches its richer telemetry surface through the native TypeScript plugin. Pi support installs this checkout as a Pi package, which exposes the repo extension, bundled schema validation, and slash-command aliases across working directories. Pi currently records context compression without the Claude/Gemini auto-vs-manual trigger split supported by the shared hook. Only the Gemini manifest registers both triggers. Grok uses native .grok/hooks/ (or plugin hooks) with direct support for SessionStart/End, Pre/PostToolUse*, UserPromptSubmit, Stop, PreCompact, Subagent*; project hooks require one-time trust. Grok config is TOML and schema validation uses a permissive stub until an official schema is published.

## Using Agent Smith

Claude Code, Codex, OpenCode, and Pi currently expose these slash commands:

```text
/agent-smith:analyze
/agent-smith:analyze-fast
/agent-smith:upgrade-settings
```

Gemini currently ships the hook extension plus the shared shell commands below. Slash-command parity can come later. Pi provides the same command names through the installed package's prompt-template aliases. Grok discovers the skills under `.grok/skills/` (or via plugin) and exposes them as `/analyze-config`, `/analyze-fast`, `/upgrade-settings` (or full `/agent-smith:analyze` via skill name). The hooks provide the telemetry surface.

Useful commands:

```bash
bash scripts/metrics-rollup.sh
bash scripts/analyze-config.sh --sessions 50
bash scripts/analyze-config.sh --llm --sessions 50
bash scripts/refresh-schemas.sh
bash scripts/validate-agent-config.sh --tool codex --refresh
make agent-upgrade-settings TOOL=codex
make app-doctor
```

Use the checkout launcher for the CLI. Run `./agent-smith --runtime` to check which implementation it selected.

```bash
./agent-smith doctor
./agent-smith report
./agent-smith improve --tool codex
./agent-smith loop --tool codex
./agent-smith install-grok
```

## How It Works

```text
        ┌───────────┐
        │  COLLECT  │◄────────────────────┐
        │ hooks and │                     │
        │ plugins   │                     │
        └─────┬─────┘                     │
              │                           │
              ▼                           │
        ┌───────────┐                     │
        │  ROLL UP  │                     │
        │ JSONL to  │                     │
        │  SQLite   │                     │
        └─────┬─────┘                     │
              │                           │
              ▼                           │
        ┌───────────┐                     │
        │  ANALYZE  │                     │
        │  raw or   │                     │
        │ agent-led │                     │
        └─────┬─────┘                     │
              │                           │
              ▼                           │
        ┌───────────┐                     │
        │   APPLY   │                     │
        │ safe fixes│                     │
        │ and review│                     │
        └─────┬─────┘                     │
              │                           │
              ▼                           │
        ┌───────────┐                     │
        │  BETTER   │─────────────────────┘
        │  AGENT    │
        │   LOOP    │
        └───────────┘
```

- Collect: hooks or plugins emit structured events into `~/.config/agent-smith/events.jsonl`.
- Roll up events into `~/.config/agent-smith/rollup.db`. Shell and CLI rollups share the same cursor. The shell command also drains complete batches and calculates transcript costs. Existing databases migrate on first use.
- The shell analyzer saves reports under `~/.config/agent-smith/reports/`. The CLI prints text or JSON and stores loop history in SQLite.
- Apply: safe changes can be applied automatically; larger configuration or workflow changes stay reviewable.

The default CLI path produces a local raw report. The slash command `/agent-smith:analyze` defaults to the smarter agent-backed path. Automatic analysis is disabled by default.

When `--include-settings` is enabled for agent-backed analysis, Agent Smith redacts obvious secret-bearing keys before sending the settings snapshot to the active agent.

### What Gets Collected

| Event | Typical trigger |
| --- | --- |
| `session_start` | Session begins |
| `session_stop` | Turn or session ends |
| `session_error` | OpenCode session crashes |
| `tool_attempt` | Selected tool starts |
| `tool_failure` | Tool execution fails |
| `tool_success` | OpenCode confirms a successful Bash retry after a recorded failure |
| `command_failure` | Shell command exits non-zero |
| `permission_request` | Claude Code or Gemini CLI displays a permission prompt |
| `permission_denied` | Permission request is denied |
| `permission_granted` | OpenCode permission is granted |
| `file_edited` | OpenCode edit telemetry fires |
| `clarifying_question` | Prompt is vague or ambiguous |
| `test_failure_loop` | Repeated test failures after edits |
| `test_recovered` | First passing post-edit test after a session reaches three consecutive failures |
| `context_compression` | Host compacts or compresses context |

Older Claude Code and Gemini CLI hooks recorded permission prompts as `permission_denied`. Those historical entries remain unchanged because the prompt alone does not reveal the decision.

Not every host exposes every event. Metrics are tagged by initiating agent, and analysis stays scoped per agent.

When the host provides structured shell-failure payloads, Agent Smith records command text, exit code, output snippets, and turn or tool identifiers so the raw event stream stays actionable.

### Session Cost

Session start stores the transcript path. Stop hooks snapshot token usage and estimated USD cost as a session progresses. The draining rollup persists usage in SQLite and retries when the matching host session has yet to arrive.

## Data Location

```text
~/.config/agent-smith/
├── events.jsonl          # Raw metric events
├── rollup.db             # SQLite rollup database
├── reports/              # Generated analysis reports
├── .session_start_ts_*   # Temporary timing files
├── .cost_snapshot_*      # Temporary cost snapshots
├── .transcript_paths     # Transcript lookup state
└── .test_fail_count_*    # Consecutive test failure counters
```

## Development

### Repo Layout

| Path | Purpose |
| --- | --- |
| `agent-smith-blood/` | Native CLI, SQLite rollup and cross-runtime tests |
| `agent-smith-app/` | TypeScript fallback, npm CLI and shared offline dashboard assets |
| `.claude-plugin/` | Claude Code manifest |
| `.codex-plugin/` | Codex manifest |
| `antigravity/` | Antigravity CLI native hook template |
| `gemini-extension/` | Gemini CLI extension |
| `opencode-plugin/` | Native OpenCode plugin |
| `.pi/extensions/agent-smith/` | Pi extension entrypoint packaged from this repo |
| `.codex/hooks.json` | Repo-local Codex hook registration |
| `schemas/` | Bundled schema snapshots such as Pi settings |
| `hooks/` | Shared shell hook scripts and libraries |
| `scripts/` | Rollup, analysis, schema, and helper scripts |
| `commands/` | Slash-command prompts |
| `skills/` | Agent Smith skills |
| `tests/` | Bats and integration tests |

### Maintainer Dependencies

- Blood 0.0.22, Clang 16+ and SQLite with development headers for the native CLI
- `bun` for the standalone app, the OpenCode plugin, and TypeScript checks
- `bats` for the shell test suites
- `jq` for JSON validation and release helpers
- `shellcheck` for shell linting
- `shfmt` for shell formatting checks
- `markdownlint` for README, command, and skill docs
- `gh` for GitHub release creation

### Validation

Run this before pushing or updating a PR:

```bash
make pre-push
```

To install the tracked git hook for this clone:

```bash
make install-git-hooks
```

Targeted local checks:

```bash
make test
make blood-test
make blood-bench
make lint
make format-check
make typecheck
```

### Releases

Agent Smith uses [`VERSION`](VERSION) for the native executable and package manifests. `make blood-package-test` builds and tests a host-specific archive and checksum in `agent-smith-blood/dist/`. Publishing a GitHub release triggers CI to build and test all three platforms before attaching the archives and checksums to that release.

```bash
# one-command release: run tests, bump, commit, tag, push, and publish notes
make release VERSION=1.0.1
```

If you edit [`VERSION`](VERSION) by hand, run `make sync-version` to update the Claude, Codex, Gemini, and Grok manifests plus [`agent-smith-app/package.json`](agent-smith-app/package.json) and [`opencode-plugin/package.json`](opencode-plugin/package.json).

`make release` accepts the same stable `major.minor.patch` versions as the upgrader. Each component must be a decimal integer from 0 through 18446744073709551615 without leading zeros. Prerelease suffixes and build metadata are rejected. To update version files for a prerelease without publishing, use `make set-version VERSION=1.0.1-rc.1`.

Check out `main` and run `git pull --ff-only origin main` before releasing. The script requires a clean worktree, local `main` matching the freshly fetched `origin/main`, and an authenticated `gh` session. It rejects detached HEAD and other branches even at the same commit. Before changing version files or creating tags, it runs `make release-test` (`make deps` + `make test`) separately from the broader `make pre-push` checks.

The GitHub release flow does not publish the standalone CLI package to npm for you. After cutting the repo release, publish it separately from `agent-smith-app/` when you are ready:

```bash
cd agent-smith-app
npm publish
```

### Makefile Helpers

```bash
# Run skills through any agent
make agent-analyze TOOL=claude
make agent-analyze TOOL=gemini
make agent-validate-schemas TOOL=codex
make agent-upgrade-settings TOOL=codex
make agent-loop TOOL=opencode        # review schema and telemetry
make agent-analyze TOOL=grok
make improve TOOL=grok

# Override session window
make agent-analyze TOOL=codex SESSIONS=100
make grok-install

# Local schema tools
make refresh-schemas                  # Refresh all schema caches
make refresh-schemas TOOL=codex       # Refresh one schema cache
make validate-agent-config TOOL=codex

# Full repo validation before push
make pre-push
make install-git-hooks
```

The Makefile keeps a single parameterized interface: use `TOOL=claude|gemini|codex|opencode|pi|grok|antigravity` for the agent-backed `agent-*`, `refresh-schemas`, and `validate-agent-config` targets.

## License

MIT
