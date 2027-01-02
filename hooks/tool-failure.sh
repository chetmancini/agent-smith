#!/bin/bash
# PostToolUseFailure hook: log tool failures as metrics
# Never blocks the agent — exits 0 always

set -euo pipefail

_script="${BASH_SOURCE[0]}"
[ -L "$_script" ] && _script="$(readlink "$_script")"
SCRIPT_DIR="$(cd "$(dirname "$_script")" && pwd)"
source "${SCRIPT_DIR}/lib/dispatch.sh" tool-failure

input=$(cat)
raw_tool_name=$(echo "$input" | jq -r '.tool_name // "unknown"')
tool_name=$(normalize_hook_tool_name "$raw_tool_name")
command=$(echo "$input" | jq -r '.tool_input.command // ""')
file_path=$(echo "$input" | jq -r '.tool_input.file_path // .filePath // ""')
session_id=$(echo "$input" | jq -r '.session_id // .sessionId // empty')
turn_id=$(echo "$input" | jq -r '.turn_id // .turnId // empty')
tool_use_id=$(echo "$input" | jq -r '.tool_use_id // .toolUseId // empty')

restore_metrics_session_id "$session_id" || true

case "$(metrics_tool_name)" in
codex | opencode | gemini | pi)
	# Some hosts serialize the response object as JSON inside the hook payload.
	response=$(jq -c '
		.tool_response | if type == "string" then fromjson? else . end
		| select(type == "object")
		| (.exit_code // .exitCode // .status // .["Exit Code"] // 0) as $code
		| (.stderr // .error // .message // .Stderr) as $stderr
		| {code: $code, stderr: ($stderr // ""), stdout: (.stdout // .Stdout // ""),
		   error: ($stderr // "exit \($code)")}
	' <<<"$input")
	[ -n "$response" ] || exit 0
	exit_code=$(jq -r '.code' <<<"$response")
	case "$exit_code" in
	'' | 0) exit 0 ;;
	esac
	stderr_text=$(jq -r '.stderr' <<<"$response")
	stdout_text=$(jq -r '.stdout' <<<"$response")
	error=$(jq -r '.error' <<<"$response")
	;;
*)
	exit_code=""
	stderr_text=""
	stdout_text=""
	error=$(jq -r '.error // ""' <<<"$input")
	;;
esac

# Skip expected non-zero exits that aren't real failures
if [ "$tool_name" = "Bash" ]; then
	case "${command#"${command%%[![:space:]]*}"}" in
	"command -v"* | "which "* | "test -"* | "[ -"* | "git rev-parse"* | "hash "* | "type "*) exit 0 ;;
	esac
fi

metrics_on_tool_failure "$tool_name" "$error" "$command" "$exit_code" "$stderr_text" "$stdout_text" "$file_path" "$turn_id" "$tool_use_id"

exit 0
