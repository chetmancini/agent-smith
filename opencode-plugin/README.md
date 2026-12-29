# agent-smith-opencode

OpenCode plugin for [Agent Smith](https://github.com/chetmancini/agent-smith) — self-tuning feedback loop with session metrics and analysis.

## Installation

Post-edit test discovery requires Bash and `jq` on your PATH. The package includes the shared test discovery script.

### Via opencode.json (recommended)

Add to your `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["agent-smith-opencode"]
}
```

### From local clone

In a local clone, run `make opencode-install opencode-build` from the repo root before adding the plugin. Rebuild after changing the plugin or `scripts/find-test-target.sh`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["./path/to/agent-smith/opencode-plugin"]
}
```

## Features

This plugin provides the supported OpenCode integration for Agent Smith:

| Event | Metric | Description |
|-------|--------|-------------|
| `session.created` | `session_start` | Session lifecycle tracking |
| `session.idle` | `session_stop` | Session end with reason |
| `session.error` | `session_error` | **OpenCode-only**: crashed sessions |
| `session.compacted` | `context_compression` | Context compression events |
| `permission.replied` | `permission_denied/granted` | Permission tracking |
| `file.edited` | `file_edited` | **OpenCode-only**: all file edits |
| `tool.execute.before` | `tool_attempt` | Tool name and session only, without arguments |
| `tool.execute.after` | `tool_failure` | Tool failure tracking |
| `tool.execute.after` | `test_failure_loop` | Auto-test runner after edits |
| `chat.message` | `clarifying_question` | Vague prompt detection |

### OpenCode-Exclusive Metrics

The native plugin captures events that have no Claude Code equivalent:

- **`session_error`** — Tracks sessions that crashed (not just completed)
- **`file_edited`** — Tracks all file edits with line change counts  
- **`permission_granted`** — Tracks permission grants (not just denials)

## How It Works

Metrics are written to `~/.config/agent-smith/events.jsonl` alongside the other agents' events. Set `METRICS_DIR` to use a different directory for both metrics and session state.

In a local checkout the plugin uses the built `agent-smith-blood/agent-smith` executable automatically. The standalone npm package writes events directly in TypeScript. Set `AGENT_SMITH_BLOOD_BIN` to an absolute executable path to use Blood from either installation. If the executable is missing, the plugin keeps collecting events in TypeScript.

Set `AGENT_SMITH_RUNTIME=typescript` to force the TypeScript writer even when a binary is configured. Use `AGENT_SMITH_RUNTIME=blood` or leave it unset to prefer Blood.

Run analysis with:

```bash
# From the agent-smith repo
make agent-analyze TOOL=opencode
```

Or use the `/agent-smith:analyze` slash command inside OpenCode.

## Development

```bash
cd opencode-plugin
bun install --frozen-lockfile
bun run typecheck
bun run build
```

## License

MIT
