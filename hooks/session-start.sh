#!/bin/bash
# Session start hook: emit session_start metric and persist transcript path
# Reads PROJECT_TYPE from environment (set by user's own hooks) or defaults to "unknown"

set -euo pipefail

_script="${BASH_SOURCE[0]}"
[ -L "$_script" ] && _script="$(readlink "$_script")"
SCRIPT_DIR="$(cd "$(dirname "$_script")" && pwd)"
source "${SCRIPT_DIR}/lib/dispatch.sh" session-start

input=$(cat)
transcript_path=$(echo "$input" | jq -r '.transcript_path // ""')
cwd=$(echo "$input" | jq -r '.cwd // empty')
session_id=$(echo "$input" | jq -r '.session_id // .sessionId // empty')

if [ -z "$cwd" ]; then
	cwd="${CLAUDE_PROJECT_DIR:-${GROK_WORKSPACE_ROOT:-$(pwd)}}"
fi

session_id=$(metrics_session_hint "$session_id")

metrics_on_session_start "$cwd" "${PROJECT_TYPE:-unknown}" "$session_id" "$transcript_path"

exit 0
