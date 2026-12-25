#!/bin/bash
# A permission dialog gives no evidence of the subsequent decision.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/lib/dispatch.sh" permission-request

input=$(cat)
tool_name=$(jq -r '.tool_name // .details.tool_name // .details.toolName // .tool // "unknown"' <<<"$input")
session_id=$(jq -r '.session_id // .sessionId // empty' <<<"$input")
restore_metrics_session_id "$session_id" || true

metrics_on_permission_request "$(normalize_hook_tool_name "$tool_name")"
