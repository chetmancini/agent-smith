#!/bin/bash
# PostCompact hook: emit context_compression metric
# Never blocks the agent — exits 0 always

set -euo pipefail

_script="${BASH_SOURCE[0]}"
[ -L "$_script" ] && _script="$(readlink "$_script")"
SCRIPT_DIR="$(cd "$(dirname "$_script")" && pwd)"
source "${SCRIPT_DIR}/lib/dispatch.sh" compact

input=$(cat)
transcript_path=$(echo "$input" | jq -r '.transcript_path // ""')
session_id=$(echo "$input" | jq -r '.session_id // .sessionId // ""')

if ! restore_metrics_session_id "$session_id"; then
	METRICS_SESSION_ID=$(derive_session_id "")
	export METRICS_SESSION_ID
fi

# The matcher value tells us whether this was auto or manual compact.
# We receive it via COMPACT_TRIGGER env var set by the hook registration,
# or default to "unknown".
trigger=$(jq -r --arg fallback "${COMPACT_TRIGGER:-unknown}" '.trigger // $fallback' <<<"$input")

metrics_on_context_compression "$trigger" "$transcript_path"

# Compaction rewrites the transcript, invalidating the line-based cursor used
# by snapshot_session_cost. Remove it so the next Stop does a full (cheap) rescan.
if [ "$AGENT_METRICS_ENABLED" = "1" ]; then
	cost_key=$(metrics_host_key "$METRICS_SESSION_ID" "$(metrics_tool_name)")
	rm -f "${METRICS_DIR}/.cost_cursor_${cost_key}" 2>/dev/null || true
fi

exit 0
