#!/bin/bash
# Config analyzer: gather metrics and optionally invoke the active agent for tuning suggestions
# Usage: analyze-config.sh [--sessions N] [--project NAME] [--tool claude|gemini|codex|opencode|pi|grok|antigravity] [--llm] [--include-settings] [--auto]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/runtime.sh
source "$SCRIPT_DIR/lib/runtime.sh"
agent_smith_select_runtime "$SCRIPT_DIR/.."

if [[ -n "$SMITH_NATIVE" ]]; then
	exec "$SMITH_NATIVE" analyze-config "$@"
fi

METRICS_DIR="${METRICS_DIR:-${HOME}/.config/agent-smith}"
DB_FILE="${METRICS_DIR}/rollup.db"
SESSIONS=50
USE_LLM=0
INCLUDE_SETTINGS=0
AUTO_MODE=0
PROJECT_FILTER=""
TOOL_FILTER="${AGENT_SMITH_TOOL:-}"

# Plugin root (script lives in scripts/)
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/lib/agent-tool.sh
source "${SCRIPT_DIR}/lib/agent-tool.sh"
# shellcheck source=scripts/lib/metrics-db.sh
source "${SCRIPT_DIR}/lib/metrics-db.sh"

while [ $# -gt 0 ]; do
	case "$1" in
	--sessions)
		SESSIONS="$2"
		shift 2
		;;
	-h | --help)
		cat <<'EOF'
Usage: analyze-config.sh [--sessions N] [--project NAME] [--tool claude|gemini|codex|opencode|pi|grok|antigravity] [--llm] [--include-settings] [--auto]

Generate a local Agent Smith metrics report, optionally followed by active-agent recommendations.
EOF
		exit 0
		;;
	--llm)
		USE_LLM=1
		shift
		;;
	--include-settings)
		INCLUDE_SETTINGS=1
		shift
		;;
	--auto)
		AUTO_MODE=1
		shift
		;;
	--project)
		PROJECT_FILTER="$2"
		shift 2
		;;
	--tool)
		TOOL_FILTER="$2"
		shift 2
		;;
	*) shift ;;
	esac
done

if ! [[ "$SESSIONS" =~ ^[1-9][0-9]*$ ]]; then
	echo "Error: --sessions must be a positive integer" >&2
	exit 1
fi

if [ -n "$TOOL_FILTER" ] && ! agent_smith_validate_tool_name "$TOOL_FILTER"; then
	echo "Error: unsupported tool '$TOOL_FILTER' (expected claude, gemini, codex, opencode, pi, grok, or antigravity)" >&2
	exit 1
fi

if [ "$USE_LLM" -eq 1 ]; then
	# LLM-backed analysis should stay scoped to the active agent by default.
	TOOL_FILTER="$(agent_smith_detect_tool "$TOOL_FILTER")"
fi

ensure_private_dir() {
	local path="$1"
	local old_umask
	old_umask=$(umask)
	umask 077
	mkdir -p "$path" 2>/dev/null || true
	umask "$old_umask"
	chmod 700 "$path" 2>/dev/null || true
}

harden_private_file() {
	local path="$1"
	[ -e "$path" ] || return 0
	chmod 600 "$path" 2>/dev/null || true
}

llm_cli_bin() {
	agent_smith_cli_bin "$1"
}

llm_cli_label() {
	case "$1" in
	claude) printf '%s\n' 'Claude' ;;
	antigravity) printf '%s\n' 'Antigravity CLI' ;;
	gemini) printf '%s\n' 'Gemini CLI' ;;
	codex) printf '%s\n' 'Codex' ;;
	grok) printf '%s\n' 'Grok' ;;
	opencode) printf '%s\n' 'OpenCode' ;;
	pi) printf '%s\n' 'Pi' ;;
	*) return 1 ;;
	esac
}

run_llm_prompt() {
	case "$LLM_TOOL" in
	claude)
		"$LLM_BIN" -p --output-format text "$prompt" >"$output_file" 2>/dev/null
		;;
	antigravity)
		"$LLM_BIN" --mode plan --disable-slash-commands -p "$prompt" >"$output_file" 2>/dev/null
		;;
	gemini)
		"$LLM_BIN" -p "$prompt" >"$output_file" 2>/dev/null
		;;
	codex)
		"$LLM_BIN" exec -C "$PLUGIN_ROOT" "$prompt" >"$output_file" 2>/dev/null
		;;
	opencode)
		"$LLM_BIN" run "$prompt" >"$output_file" 2>/dev/null
		;;
	pi)
		cd "$PLUGIN_ROOT"
		"$LLM_BIN" -p "$prompt" >"$output_file" 2>/dev/null
		;;
	grok)
		"$LLM_BIN" -p "$prompt" >"$output_file" 2>/dev/null
		;;
	*)
		return 1
		;;
	esac
}

redact_settings_json() {
	local settings_path="$1"

	[ -f "$settings_path" ] || return 0

	if command -v jq >/dev/null 2>&1; then
		jq '
			def secret_key:
				ascii_downcase
				| test("(^|[-_])(apikey|apikeyid|token|secret|password|passwd|authorization|auth|credential|privatekey|private_key|clientsecret|client_secret|accesstoken|access_token|refreshtoken|refresh_token|sessiontoken|session_token)([-_]|$)");
			def redact:
				if type == "object" then
					with_entries(
						if (.key | secret_key) then
							.value = "[REDACTED]"
						else
							.value |= redact
						end
					)
				elif type == "array" then
					map(redact)
				else
					.
				end;
			redact
		' "$settings_path" 2>/dev/null && return 0
	fi

	# Fallback for environments without jq or malformed JSON: redact obvious
	# quoted key/value pairs without trying to fully parse the document.
	sed -E \
		-e 's/("([^"]*(api[_-]?key|token|secret|password|passwd|authorization|credential|private[_-]?key|client[_-]?secret)[^"]*)"[[:space:]]*:[[:space:]]*)"[^"]*"/\1"[REDACTED]"/Ig' \
		"$settings_path"
}

redact_settings_toml() {
	local settings_path="$1"

	[ -f "$settings_path" ] || return 1

	awk '
		function is_secret_key(key, lowered) {
			lowered = tolower(key)
			return lowered ~ /(^|[-_])(api[_-]?key|api[_-]?keyid|token|secret|password|passwd|authorization|auth|credential|private[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?token)([-_]|$)/
		}

		{
			line = $0
			if (match(line, /^[[:space:]]*([[:alnum:]_.-]+)[[:space:]]*=/)) {
				key = substr(line, RSTART, RLENGTH)
				gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
				sub(/[[:space:]]*=$/, "", key)
				if (is_secret_key(key)) {
					sub(/=.*/, "= \"[REDACTED]\"", line)
				}
			}
			print line
		}
	' "$settings_path"
}

read_redacted_settings_snapshot() {
	local tool="$1"
	local settings_path

	case "$tool" in
	codex)
		if settings_path=$(agent_smith_first_existing_tool_config codex); then
			redact_settings_toml "$settings_path"
			return $?
		fi
		return 1
		;;
	opencode)
		if settings_path=$(agent_smith_first_existing_tool_config opencode); then
			redact_settings_json "$settings_path"
			return $?
		fi
		return 1
		;;
	gemini | antigravity)
		if settings_path=$(agent_smith_first_existing_tool_config "$tool"); then
			redact_settings_json "$settings_path"
			return $?
		fi
		return 1
		;;
	pi)
		if settings_path=$(agent_smith_first_existing_tool_config pi); then
			redact_settings_json "$settings_path"
			return $?
		fi
		return 1
		;;
	grok)
		if settings_path=$(agent_smith_first_existing_tool_config grok); then
			redact_settings_toml "$settings_path"
			return $?
		fi
		return 1
		;;
	claude | "")
		if settings_path=$(agent_smith_first_existing_tool_config claude); then
			redact_settings_json "$settings_path"
			return $?
		fi
		return 1
		;;
	*)
		return 1
		;;
	esac
}

if ! command -v sqlite3 >/dev/null 2>&1; then
	echo "Error: sqlite3 not found" >&2
	exit 1
fi

if [ ! -f "$DB_FILE" ]; then
	echo "Error: Metrics database not found at $DB_FILE" >&2
	echo "Run 'bash ${PLUGIN_ROOT}/scripts/metrics-rollup.sh' first to process events." >&2
	exit 1
fi

agent_smith_metrics_apply_reporting_views "$DB_FILE"

escaped_tool_filter() {
	printf '%s' "$1" | sed "s/'/''/g"
}

tool_filter_label() {
	if [ -n "$TOOL_FILTER" ]; then
		printf ', tool: %s' "$TOOL_FILTER"
	fi
}

tool_capability_notes() {
	case "$1" in
	claude)
		printf '%s\n' "Claude currently emits all report sections below."
		;;
	codex)
		cat <<'EOF'
- `API Errors` and `Tool Success Rates` are not collected for Codex.
- Codex records session and subagent lifecycle, compaction, vague prompts and Bash failures.
EOF
		;;
	opencode)
		cat <<'EOF'
- `API Errors`, `Tool Success Rates`, and `Subagent*` sections are not collected for OpenCode with the current Agent Smith integration.
- OpenCode-specific `session_error`, `permission_granted`, and `file_edited` signals are summarized below when present.
EOF
		;;
	pi)
		cat <<'EOF'
- Pi currently emits session lifecycle, vague prompt, context compression, and Bash/Edit/Write telemetry through the repo-local extension.
- Permission prompts, explicit session-error events, and subagent signals are not surfaced by the current Pi integration.
EOF
		;;
	antigravity)
		printf '%s\n' 'Antigravity records session starts and stops, selected tool attempts and failures without command text or tool output.'
		;;
	grok)
		cat <<'EOF'
- Grok support uses native hooks (SessionStart/End, Pre/PostToolUse, UserPromptSubmit, Stop, PreCompact, Subagent*, etc.).
- Config is TOML; telemetry surface aims to match Claude/Gemini parity via hooks.
EOF
		;;
	*)
		printf '%s\n' "This report may mix agents with different telemetry surfaces. Compare sections with that capability drift in mind."
		;;
	esac
}

section_not_collected_note() {
	local tool="$1"
	local section_label="$2"
	local tool_label
	tool_label=$(agent_smith_tool_label "$tool" 2>/dev/null || printf '%s' "$tool")
	printf 'Not collected for %s with the current Agent Smith integration.\n' "$tool_label"
	printf '%s\n' "This section is left in place so cross-agent reports keep a stable shape."
	printf '%s\n' "Affected area: ${section_label}."
}

tool_supports_stop_failures() {
	case "$1" in
	"" | claude) return 0 ;;
	*) return 1 ;;
	esac
}

tool_supports_tool_success_rates() {
	case "$1" in
	"" | claude) return 0 ;;
	*) return 1 ;;
	esac
}

tool_supports_subagent_metrics() {
	case "$1" in
	"" | claude | codex | gemini | grok) return 0 ;;
	*) return 1 ;;
	esac
}

# Build the session-filter subquery used by all metric queries.
# When --project is set, restrict to sessions whose cwd basename matches.
session_filter_subquery() {
	local sql="SELECT tool, session_id FROM reporting_sessions WHERE started_at IS NOT NULL"
	if [ -n "$TOOL_FILTER" ]; then
		local escaped_tool
		escaped_tool=$(escaped_tool_filter "$TOOL_FILTER")
		sql="$sql AND tool = '${escaped_tool}'"
	fi
	if [ -n "$PROJECT_FILTER" ]; then
		local escaped
		escaped=$(printf '%s' "$PROJECT_FILTER" | sed "s/'/''/g")
		sql="$sql AND project = '${escaped}'"
	fi
	sql="$sql ORDER BY started_at DESC LIMIT $SESSIONS"
	printf '%s' "$sql"
}

# --- SQL Queries ---

query_tool_failures() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            tool_name,
            COUNT(*) as total_failures,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM reporting_events
        WHERE event_type = 'tool_failure'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY tool_name
        ORDER BY total_failures DESC
        LIMIT 15;
    " 2>/dev/null || echo "(no data)"
}

query_recent_failure_examples() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            ts,
            session_id,
            tool_name,
            COALESCE(command, '') as command,
            COALESCE(exit_code, '') as exit_code,
            COALESCE(file_path, '') as file_path,
            stderr_or_error,
            COALESCE(stdout_snippet, '') as stdout_snippet
        FROM reporting_events
        WHERE event_type = 'tool_failure'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        ORDER BY ts DESC
        LIMIT 12;
    " 2>/dev/null || echo "(no data)"
}

query_permission_denials() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            tool_name,
            COUNT(*) as denial_count,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM reporting_events
        WHERE event_type = 'permission_denied'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY tool_name
        ORDER BY denial_count DESC;
    " 2>/dev/null || echo "(no data)"
}

query_auto_permission_denials() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            json_extract(metadata, '$.tool_name') as tool_name,
            json_extract(metadata, '$.reason') as reason,
            COUNT(*) as denial_count,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM events
        WHERE event_type = 'permission_auto_denied'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY tool_name, reason
        ORDER BY denial_count DESC;
    " 2>/dev/null || echo "(no data)"
}

query_permission_grants() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            tool_name,
            COUNT(*) as grant_count,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM reporting_events
        WHERE event_type = 'permission_granted'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY tool_name
        ORDER BY grant_count DESC;
    " 2>/dev/null || echo "(no data)"
}

query_test_loops() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            session_id,
            COUNT(*) as loop_events,
            MAX(failure_count) as max_failures,
            test_command
        FROM reporting_events
        WHERE event_type = 'test_failure_loop'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY session_id
        ORDER BY max_failures DESC
        LIMIT 10;
    " 2>/dev/null || echo "(no data)"
}

query_clarifying_questions() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            COUNT(*) as total_clarifications,
            COUNT(DISTINCT session_id) as sessions_with_clarification,
            (SELECT COUNT(*) FROM ($(session_filter_subquery))) as total_sessions
        FROM reporting_events
        WHERE event_type = 'clarifying_question'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          );
    " 2>/dev/null || echo "(no data)"
}

query_session_outcomes() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            COALESCE(end_reason, stop_reason) as reason,
            COUNT(*) as count,
            ROUND(AVG(duration_seconds), 0) as avg_duration_s,
            ROUND(MAX(duration_seconds), 0) as max_duration_s
        FROM reporting_sessions
        WHERE (tool, session_id) IN (
            $(session_filter_subquery)
        )
        AND reason IS NOT NULL
        GROUP BY reason
        ORDER BY count DESC;
    " 2>/dev/null || echo "(no data)"
}

query_session_errors() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            error,
            COUNT(*) as total_errors,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM reporting_events
        WHERE event_type = 'session_error'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY error
        ORDER BY total_errors DESC;
    " 2>/dev/null || echo "(no data)"
}

query_overview() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            tool,
            COUNT(DISTINCT session_id) as sessions,
            SUM(event_count) as total_events,
            SUM(failure_count) as failures,
            SUM(test_loop_count) as test_loops,
            SUM(clarification_count) as clarifications,
            SUM(denial_count) as denials,
            SUM(auto_denial_count) as auto_denials
        FROM reporting_sessions
        WHERE (tool, session_id) IN (
            $(session_filter_subquery)
        )
        GROUP BY tool
        ORDER BY sessions DESC;
    " 2>/dev/null || echo "(no data)"
}

query_project_breakdown() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            project,
            COUNT(DISTINCT session_id) as sessions,
            SUM(event_count) as total_events,
            SUM(failure_count) as failures,
            SUM(test_loop_count) as test_loops,
            SUM(clarification_count) as clarifications,
            SUM(denial_count) as denials,
            ROUND(AVG(duration_seconds), 0) as avg_duration_s
        FROM reporting_sessions
        WHERE project IS NOT NULL
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY project
        ORDER BY sessions DESC
        LIMIT 20;
    " 2>/dev/null || echo "(no data)"
}

query_session_costs() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            COUNT(*) as total_sessions,
            ROUND(SUM(estimated_cost_usd), 4) as total_cost_usd,
            ROUND(AVG(estimated_cost_usd), 4) as avg_cost_usd,
            ROUND(MAX(estimated_cost_usd), 4) as max_cost_usd,
            ROUND(SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens), 0) as total_tokens
        FROM reporting_sessions
        WHERE (tool, session_id) IN (
            $(session_filter_subquery)
        )
        AND estimated_cost_usd > 0;
    " 2>/dev/null || echo "(no data)"
}

query_compressions() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            COUNT(*) as total_compressions,
            COUNT(DISTINCT session_id) as sessions_with_compression,
            SUM(CASE WHEN trigger = 'auto' THEN 1 ELSE 0 END) as auto_count,
            SUM(CASE WHEN trigger = 'manual' THEN 1 ELSE 0 END) as manual_count,
            ROUND(AVG(transcript_lines), 0) as avg_transcript_lines
        FROM reporting_events
        WHERE event_type = 'context_compression'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          );
    " 2>/dev/null || echo "(no data)"
}

query_file_edits() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            file_path,
            COUNT(*) as edit_events,
            COUNT(DISTINCT session_id) as sessions_affected,
            SUM(COALESCE(CAST(json_extract(metadata, '$.lines_changed') AS INTEGER), 0)) as total_lines_changed
        FROM reporting_events
        WHERE event_type = 'file_edited'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY file_path
        ORDER BY edit_events DESC, total_lines_changed DESC
        LIMIT 15;
    " 2>/dev/null || echo "(no data)"
}

query_stop_failures() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            error_type,
            COUNT(*) as total,
            COUNT(DISTINCT session_id) as sessions_affected
        FROM reporting_events
        WHERE event_type = 'stop_failure'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY error_type
        ORDER BY total DESC;
    " 2>/dev/null || echo "(no data)"
}

query_tool_success_rates() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            a.tool_name,
            a.attempts,
            COALESCE(f.failures, 0) as failures,
            ROUND(100.0 * COALESCE(f.failures, 0) / a.attempts, 1) as failure_rate_pct
        FROM (
            SELECT
                tool_name,
                COUNT(*) as attempts
            FROM reporting_events
            WHERE event_type = 'tool_attempt'
              $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
              AND (tool, session_id) IN ($(session_filter_subquery))
            GROUP BY tool_name
        ) a
        LEFT JOIN (
            SELECT
                tool_name,
                COUNT(*) as failures
            FROM reporting_events
            WHERE event_type = 'tool_failure'
              $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
              AND (tool, session_id) IN ($(session_filter_subquery))
            GROUP BY tool_name
        ) f ON a.tool_name = f.tool_name
        ORDER BY a.attempts DESC;
    " 2>/dev/null || echo "(no data)"
}

query_subagent_usage() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            agent_type,
            COUNT(*) as spawns,
            COUNT(DISTINCT session_id) as sessions
        FROM reporting_events
        WHERE event_type = 'subagent_start'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY agent_type
        ORDER BY spawns DESC;
    " 2>/dev/null || echo "(no data)"
}

query_subagent_durations() {
	sqlite3 -header -column "$DB_FILE" "
        SELECT
            agent_type,
            COUNT(*) as completed,
            ROUND(AVG(duration_seconds), 1) as avg_duration_s,
            ROUND(MAX(duration_seconds), 0) as max_duration_s
        FROM reporting_events
        WHERE event_type = 'subagent_stop'
          $(if [ -n "$TOOL_FILTER" ]; then printf "AND tool = '%s'" "$(escaped_tool_filter "$TOOL_FILTER")"; fi)
          AND (tool, session_id) IN (
              $(session_filter_subquery)
          )
        GROUP BY agent_type
        ORDER BY completed DESC;
    " 2>/dev/null || echo "(no data)"
}
# --- Gather Data ---

if [ -n "$PROJECT_FILTER" ]; then
	echo "Gathering metrics from last $SESSIONS sessions$(tool_filter_label) (project: $PROJECT_FILTER)..."
else
	echo "Gathering metrics from last $SESSIONS sessions$(tool_filter_label)..."
fi

echo "  -> Querying overview by tool..."
OVERVIEW=$(query_overview)
echo "  -> Querying tool failure rates..."
TOOL_FAILURES=$(query_tool_failures)
echo "  -> Querying recent failure examples..."
FAILURE_EXAMPLES=$(query_recent_failure_examples)
echo "  -> Querying permission denials..."
PERMISSION_DENIALS=$(query_permission_denials)
echo "  -> Querying auto-mode permission denials..."
AUTO_PERMISSION_DENIALS=$(query_auto_permission_denials)
echo "  -> Querying permission grants..."
PERMISSION_GRANTS=$(query_permission_grants)
echo "  -> Querying test failure loops..."
TEST_LOOPS=$(query_test_loops)
echo "  -> Querying clarifying question patterns..."
CLARIFYING_QUESTIONS=$(query_clarifying_questions)
echo "  -> Querying session outcomes..."
SESSION_OUTCOMES=$(query_session_outcomes)
echo "  -> Querying session errors..."
SESSION_ERRORS=$(query_session_errors)
echo "  -> Querying project breakdown..."
PROJECT_BREAKDOWN=$(query_project_breakdown)
echo "  -> Querying session costs..."
SESSION_COSTS=$(query_session_costs)
echo "  -> Querying context compressions..."
COMPRESSIONS=$(query_compressions)
echo "  -> Querying file edits..."
FILE_EDITS=$(query_file_edits)
echo "  -> Querying API errors..."
STOP_FAILURES=$(query_stop_failures)
echo "  -> Querying tool success rates..."
TOOL_SUCCESS_RATES=$(query_tool_success_rates)
echo "  -> Querying subagent usage..."
SUBAGENT_USAGE=$(query_subagent_usage)
echo "  -> Querying subagent durations..."
SUBAGENT_DURATIONS=$(query_subagent_durations)
echo "  All metrics gathered."

CAPABILITY_NOTES=$(tool_capability_notes "$TOOL_FILTER")
STOP_FAILURES_REPORT="$STOP_FAILURES"
TOOL_SUCCESS_RATES_REPORT="$TOOL_SUCCESS_RATES"
SUBAGENT_USAGE_REPORT="$SUBAGENT_USAGE"
SUBAGENT_DURATIONS_REPORT="$SUBAGENT_DURATIONS"

if ! tool_supports_stop_failures "$TOOL_FILTER"; then
	STOP_FAILURES_REPORT=$(section_not_collected_note "$TOOL_FILTER" "API Errors")
fi
if ! tool_supports_tool_success_rates "$TOOL_FILTER"; then
	TOOL_SUCCESS_RATES_REPORT=$(section_not_collected_note "$TOOL_FILTER" "Tool Success Rates")
fi
if ! tool_supports_subagent_metrics "$TOOL_FILTER"; then
	SUBAGENT_USAGE_REPORT=$(section_not_collected_note "$TOOL_FILTER" "Subagent Usage")
	SUBAGENT_DURATIONS_REPORT=$(section_not_collected_note "$TOOL_FILTER" "Subagent Durations")
fi

# Generate output filename with collision handling
date_str=$(date +%Y-%m-%d)
output_dir="${METRICS_DIR}/reports"
ensure_private_dir "$output_dir"
if [ -n "$TOOL_FILTER" ]; then
	base_name="$date_str-${TOOL_FILTER}-analysis"
else
	base_name="$date_str-analysis"
fi
output_file="${output_dir}/${base_name}.md"
suffix=2
while [ -f "$output_file" ]; do
	output_file="${output_dir}/${base_name}-${suffix}.md"
	suffix=$((suffix + 1))
done

write_raw_report() {
	local header
	header="# Config Metrics Report (raw) — $(date +%Y-%m-%d)"
	if [ -n "$PROJECT_FILTER" ]; then
		header="$header (project: $PROJECT_FILTER$(tool_filter_label))"
	elif [ -n "$TOOL_FILTER" ]; then
		header="$header (tool: $TOOL_FILTER)"
	fi
	cat >"$output_file" <<EOF
$header
Last $SESSIONS sessions analyzed$([ -n "$TOOL_FILTER" ] && printf ' for %s' "$TOOL_FILTER").

## Overview by Tool
$OVERVIEW

## Capability Notes
$CAPABILITY_NOTES

## Breakdown by Project
$PROJECT_BREAKDOWN

## Tool Failure Rates
$TOOL_FAILURES

## Recent Failure Examples
$FAILURE_EXAMPLES

## Permission Denials
$PERMISSION_DENIALS

## Auto-Mode Permission Denials
$AUTO_PERMISSION_DENIALS

## Permission Grants
$PERMISSION_GRANTS

## Test Failure Loops
$TEST_LOOPS

## Clarifying Questions
$CLARIFYING_QUESTIONS

## Session Outcomes
$SESSION_OUTCOMES

## Session Errors
$SESSION_ERRORS

## Session Costs
$SESSION_COSTS

## Context Compressions
$COMPRESSIONS

## File Edit Activity
$FILE_EDITS

## API Errors
$STOP_FAILURES_REPORT

## Tool Success Rates
$TOOL_SUCCESS_RATES_REPORT

## Subagent Usage
$SUBAGENT_USAGE_REPORT

## Subagent Durations
$SUBAGENT_DURATIONS_REPORT
EOF
	harden_private_file "$output_file"
}

# --- Raw Output Mode ---

if [ "$USE_LLM" -ne 1 ]; then
	write_raw_report
	echo "Raw report saved: $output_file"
	exit 0
fi

# --- LLM Analysis Mode ---

LLM_TOOL="$TOOL_FILTER"
LLM_BIN="$(llm_cli_bin "$LLM_TOOL")"
LLM_LABEL="$(llm_cli_label "$LLM_TOOL")"

if ! command -v "$LLM_BIN" >/dev/null 2>&1; then
	echo "Error: ${LLM_BIN} CLI not found. Re-run without --llm for a local raw report." >&2
	exit 1
fi

# Read current config for context only when explicitly requested
SETTINGS_CONTEXT="Settings snapshot omitted. Suggest any settings changes from metrics only and note when local inspection is required."
CONFIG_SECTION_TITLE="Claude Code Configuration"
CONFIG_LOCATIONS=$(
	cat <<'EOF'
Claude Code settings live in:
- Global user settings: ~/.claude/settings.json
- Project-level settings: .claude/settings.json (per repo)
- Custom slash commands: ~/.claude/commands/*.md or .claude/commands/*.md
- Hooks: registered in settings.json under the 'hooks' key
EOF
)
CONFIG_FILE_MAPPING=$(
	cat <<'EOF'
Use these mappings when suggesting changes:
- Hook timeout issues -> settings.json (hooks section)
- Permission denials -> settings.json (permissions.allow)
- Repeated auto-mode denials (same tool_name + reason) -> settings.json (permissions.allow). For Bash, prefer command-prefix patterns like `Bash(git status:*)` over a blanket `Bash`. Treat as Requires Approval.
- Test strategy issues -> custom commands or CLAUDE.md instructions
- Vague prompt handling -> custom commands, CLAUDE.md instructions
- Model/effort issues -> settings.json (model, effortLevel)
- High session costs -> model selection, prompt optimization, cache strategy
- Frequent compressions -> session length management, task decomposition
EOF
)

if [ "$TOOL_FILTER" = "codex" ]; then
	CONFIG_SECTION_TITLE="Codex Configuration"
	CONFIG_LOCATIONS=$(
		cat <<'EOF'
Codex settings live in:
- Global user settings: ~/.codex/config.toml
- Per-run overrides: codex -c key=value
- Agent skills and plugin instructions: Codex skills plus plugin-local instructions
- Tool approvals and sandbox behavior: ~/.codex/config.toml
EOF
	)
	CONFIG_FILE_MAPPING=$(
		cat <<'EOF'
Use these mappings when suggesting changes:
- Permission or sandbox friction -> ~/.codex/config.toml (approval_policy, sandbox_mode, app/tool settings)
- Prompt/instruction issues -> Codex skills, AGENTS.md, or plugin instructions
- Model/effort issues -> ~/.codex/config.toml (model, model_reasoning_effort, model_verbosity)
- High session costs -> model selection, reasoning effort, prompt optimization, cache strategy
- Frequent compressions -> task decomposition, memory usage, and instruction scope
- Do not suggest Claude-specific settings or hook changes when the filtered tool is codex
EOF
	)
elif [ "$TOOL_FILTER" = "opencode" ]; then
	CONFIG_SECTION_TITLE="OpenCode Configuration"
	CONFIG_LOCATIONS=$(
		cat <<'EOF'
OpenCode settings live in:
- Global user settings: ~/.config/opencode/opencode.json
- Global instructions: ~/.config/opencode/instructions.md
- Project-level instructions: instructions.md (per repo)
- Custom agents: opencode.json (agent key with mode, description, prompt)
- Plugins: ~/.config/opencode/plugins/ (TypeScript plugin files)
EOF
	)
	CONFIG_FILE_MAPPING=$(
		cat <<'EOF'
Use these mappings when suggesting changes:
- Permission friction -> opencode.json (permission key: read, edit, bash, etc.)
- Prompt/instruction issues -> instructions.md (global or project-level), agent prompts in opencode.json
- Model/effort issues -> opencode.json (model, small_model)
- High session costs -> model selection, prompt optimization, compaction settings
- Frequent compressions -> opencode.json (compaction key: auto, prune, reserved)
- Plugin behavior -> ~/.config/opencode/plugins/ TypeScript files
- Do not suggest Claude-specific or Codex-specific settings when the filtered tool is opencode
EOF
	)
elif [ "$TOOL_FILTER" = "antigravity" ] || [ "$TOOL_FILTER" = "gemini" ] || [ "$TOOL_FILTER" = "pi" ]; then
	CONFIG_SECTION_TITLE="${LLM_LABEL} Configuration"
	CONFIG_LOCATIONS="$(agent_smith_tool_config_candidates "$TOOL_FILTER")"
	CONFIG_FILE_MAPPING="Use the $LLM_LABEL settings schema for configuration changes. Review repository instructions for prompt and workflow changes. Only suggest settings supported by $LLM_LABEL."
elif [ "$TOOL_FILTER" = "grok" ]; then
	CONFIG_SECTION_TITLE="Grok Configuration"
	CONFIG_LOCATIONS=$(
		cat <<'EOF'
Grok settings live in:
- Global user config: ~/.grok/config.toml
- Project config (MCP only): .grok/config.toml
- Project rules: AGENTS.md (and .grok/AGENTS.md, ~/.grok/AGENTS.md)
- Hooks: .grok/hooks/*.json (project) or ~/.grok/hooks/*.json (global)
- Skills: .grok/skills/*/SKILL.md
- Plugins: .grok/plugins/ or ~/.grok/plugins/
EOF
	)
	CONFIG_FILE_MAPPING=$(
		cat <<'EOF'
Use these mappings when suggesting changes:
- Hook changes -> .grok/hooks/hooks.json or plugin hooks
- Permission / approval policy -> ~/.grok/config.toml ([ui] or [features] support_permission)
- Prompt/instruction issues -> AGENTS.md , skills, or plugin prompts
- Model selection -> ~/.grok/config.toml ([models] default, [model.*] sections)
- High session costs or context -> [session] auto_compact_threshold_percent , model choice
- Frequent compactions -> PreCompact hooks, task breakdown in instructions
- Do not suggest Claude/Codex specific keys; Grok config is TOML with [cli], [ui], [tools], [mcp_servers], etc.
EOF
	)
fi

if [ "$INCLUDE_SETTINGS" -eq 1 ]; then
	echo "  -> Reading current settings for context..."
	SETTINGS_EXCERPT=""
	if SETTINGS_EXCERPT=$(read_redacted_settings_snapshot "$TOOL_FILTER"); then
		SETTINGS_CONTEXT="Current settings snapshot included below.

\`\`\`
$SETTINGS_EXCERPT
\`\`\`"
	else
		if [ "$TOOL_FILTER" = "codex" ]; then
			SETTINGS_CONTEXT="Codex settings snapshot omitted because ~/.codex/config.toml is unavailable. Suggest Codex changes from metrics only and do not infer from Claude settings."
		elif [ "$TOOL_FILTER" = "opencode" ]; then
			SETTINGS_CONTEXT="OpenCode settings snapshot omitted because ~/.config/opencode/opencode.json is unavailable. Suggest OpenCode changes from metrics only and do not infer from Claude or Codex settings."
		elif [ "$TOOL_FILTER" = "grok" ]; then
			SETTINGS_CONTEXT="Grok settings snapshot omitted because ~/.grok/config.toml is unavailable. Suggest Grok changes from metrics only and do not infer from other agents' settings."
		else
			SETTINGS_CONTEXT="Settings snapshot omitted. Suggest any settings changes from metrics only and note when local inspection is required."
		fi
	fi
fi

# Build the analysis prompt
prompt="You are an AI agent configuration tuner. Analyze the session metrics below and produce a tuning report with specific, actionable suggestions.

## $CONFIG_SECTION_TITLE
$CONFIG_LOCATIONS

## Metrics Summary (last $SESSIONS sessions$([ -n "$PROJECT_FILTER" ] && echo ", project: $PROJECT_FILTER")$([ -n "$TOOL_FILTER" ] && echo ", tool: $TOOL_FILTER"))

### Overview by Tool
$OVERVIEW

### Capability Notes
$CAPABILITY_NOTES

### Breakdown by Project
$PROJECT_BREAKDOWN

### Tool Failure Rates
$TOOL_FAILURES

### Recent Failure Examples
$FAILURE_EXAMPLES

### Permission Denials
$PERMISSION_DENIALS

### Auto-Mode Permission Denials
$AUTO_PERMISSION_DENIALS

### Permission Grants
$PERMISSION_GRANTS

### Test Failure Loops
$TEST_LOOPS

### Clarifying Question Patterns
$CLARIFYING_QUESTIONS

### Session Outcomes
$SESSION_OUTCOMES

### Session Errors
$SESSION_ERRORS

### Session Costs
$SESSION_COSTS

### Context Compressions
$COMPRESSIONS

### File Edit Activity
$FILE_EDITS

### API Errors
$STOP_FAILURES_REPORT

### Tool Success Rates
$TOOL_SUCCESS_RATES_REPORT

### Subagent Usage
$SUBAGENT_USAGE_REPORT

### Subagent Durations
$SUBAGENT_DURATIONS_REPORT

## Settings Context
$SETTINGS_CONTEXT

## Config File Mapping
$CONFIG_FILE_MAPPING

## Instructions

Produce a report in this exact format:

# Config Analysis Report — $(date +%Y-%m-%d)

## Executive Summary
2-3 sentence overview of key findings.

## Critical Issues
Issues with >20% failure rate or significant user friction. Skip if none.

## Tuning Suggestions

### Auto-Apply (safe prompt/wording changes)
For each:
- **File**: exact path
- **Current**: relevant excerpt
- **Proposed**: replacement text
- **Rationale**: metrics-based justification

### Requires Approval (structural changes)
For each:
- **File**: exact path
- **Change type**: permission | hook timeout | hook addition | setting change
- **Proposed**: what to change
- **Risk**: what could go wrong
- **Rationale**: metrics-based justification

For permissions.allow proposals derived from Auto-Mode Permission Denials, also include: the proposed allow string (e.g. \`Bash(git status:*)\`), the source \`(tool_name, reason)\` pair, and the observed \`denial_count\` and \`sessions_affected\` from the metrics block.

## Metrics Snapshot
Key numbers table for historical tracking.

## Next Steps
What to monitor going forward.

Be specific — reference file paths, commands, exit codes, stderr snippets, metric values, and tool names when available. Only suggest changes supported by the data. If metrics show no significant issues, say so."

if [ "$AUTO_MODE" -eq 1 ]; then
	prompt="$prompt

NOTE: This is an automated analysis run. Produce the report only. Do not suggest interactive actions."
fi

echo "Running analysis with $LLM_LABEL..."
echo "  -> Building prompt ($(echo "$prompt" | wc -c | tr -d ' ') bytes)..."
echo "  -> Sending to ${LLM_LABEL} CLI (this may take 30-60s)..."

export AGENT_METRICS_ENABLED=0 AUTO_ANALYZE_ENABLED=0
if run_llm_prompt; then
	harden_private_file "$output_file"
	echo "  Analysis complete."
	echo "Report saved: $output_file"
else
	echo "Error: Failed to generate analysis report" >&2
	rm -f "$output_file"
	exit 1
fi
