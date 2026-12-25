#!/bin/bash
# Stop hook: emit session_stop metric and snapshot session cost
# Stop fires on every turn. The cost snapshot is a lightweight file that
# rollup uses as a fallback when the transcript has been deleted.
# Never blocks the agent — exits 0 always

set -euo pipefail

_script="${BASH_SOURCE[0]}"
[ -L "$_script" ] && _script="$(readlink "$_script")"
SCRIPT_DIR="$(cd "$(dirname "$_script")" && pwd)"
source "${SCRIPT_DIR}/lib/dispatch.sh" session-stop

input=$(cat)
stop_reason=$(echo "$input" | jq -r --arg default_reason "${AGENT_SMITH_DEFAULT_STOP_REASON:-completed}" '.stop_reason // .stopReason // $default_reason')
transcript_path=$(echo "$input" | jq -r '.transcript_path // ""')
session_id=$(echo "$input" | jq -r '.session_id // .sessionId // ""')

if ! restore_metrics_session_id "$session_id"; then
	METRICS_SESSION_ID=$(derive_session_id "")
	export METRICS_SESSION_ID
fi

metrics_on_session_stop "$stop_reason"
snapshot_session_cost "$transcript_path"

exit 0
