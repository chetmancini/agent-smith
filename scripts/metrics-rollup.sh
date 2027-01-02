#!/bin/bash
# Metrics rollup: process JSONL events into SQLite for querying
# Usage: metrics-rollup.sh [--rotate-at-mb N]
# Supports incremental ingestion by atomically claiming the live events file
# into per-run processing batches before ingest.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/runtime.sh
source "$SCRIPT_DIR/lib/runtime.sh"
agent_smith_select_runtime "$SCRIPT_DIR/.."

if [[ -n "$SMITH_NATIVE" ]]; then
	exec "$SMITH_NATIVE" rollup --drain
fi

METRICS_DIR="${METRICS_DIR:-${HOME}/.config/agent-smith}"
DB_FILE="${METRICS_DIR}/rollup.db"
# shellcheck source=scripts/lib/metrics-db.sh
source "${SCRIPT_DIR}/lib/metrics-db.sh"

harden_private_file() {
	local path="$1"
	[ -e "$path" ] || return 0
	chmod 600 "$path" 2>/dev/null || true
}

# A successful sqlite3 exit alone does not mean the session was ingested yet.
persist_session_cost() {
	local match=$1 input output cached created model turns cost changed
	IFS=$'\t' read -r input output cached created model turns cost || return 1
	changed=$(sqlite3 -batch -bail "$DB_FILE" "
		UPDATE sessions SET
			input_tokens = ${input},
			output_tokens = ${output},
			cache_read_tokens = ${cached},
			cache_create_tokens = ${created},
			estimated_cost_usd = ${cost},
			model = '${model//\'/\'\'}',
			assistant_turns = ${turns}
		WHERE ${match}
		RETURNING end_reason IS NOT NULL;
	" 2>/dev/null) || return 1
	[[ $changed == 0 || $changed == 1 ]] || return 1
	printf '%s' "$changed"
}

# Parse args
while [ $# -gt 0 ]; do
	case "$1" in
	--rotate-at-mb)
		# Legacy compatibility flag. Claim-based ingestion no longer rotates
		# the live events file in place, so this is intentionally a no-op.
		shift 2
		;;
	*)
		shift
		;;
	esac
done

if ! command -v sqlite3 >/dev/null 2>&1; then
	echo "Error: sqlite3 not found (ships with macOS)" >&2
	exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
	echo "Error: jq not found" >&2
	exit 1
fi

# Use the same ingestion transaction and byte cursor as report, improve and loop.
METRICS_DIR="$METRICS_DIR" bun "$SCRIPT_DIR/../agent-smith-app/src/rollup-batch.ts"
agent_smith_metrics_apply_reporting_views "$DB_FILE"

# --- Session cost calculation from transcripts ---
# Stop fires per turn. A live transcript can grow until SessionEnd, and
# failed updates must remain retryable after the transcript disappears.
TRANSCRIPT_PATHS_FILE="${METRICS_DIR}/.transcript_paths"
if [ -f "$TRANSCRIPT_PATHS_FILE" ]; then
	# shellcheck source=hooks/lib/metrics.sh
	source "${SCRIPT_DIR}/../hooks/lib/metrics.sh"

	# New hooks can append to a fresh queue while the winner processes this batch.
	WORK_FILE="${TRANSCRIPT_PATHS_FILE}.processing.$$"
	if mv -n "$TRANSCRIPT_PATHS_FILE" "$WORK_FILE" 2>/dev/null && [ -f "$WORK_FILE" ]; then
		# Do not share the retry list with another rollup claiming later arrivals.
		KEEP_FILE="${WORK_FILE}.keep"
		: >"$KEEP_FILE" 2>/dev/null || true

		# Older rows omit the tool. Only attribute those when the id is unambiguous.
		while IFS=$'\t' read -r sid tp host; do
			[ -n "$sid" ] && [ -n "$tp" ] || continue
			[[ "$sid" =~ ^[a-zA-Z0-9_-]+$ && "$host" =~ ^[a-zA-Z0-9_-]*$ ]] || continue
			cost_key=$(metrics_host_key "$sid" "$host")
			if [ -n "$host" ]; then
				session_match="session_id = '${sid}' AND tool = '${host}'"
			else
				session_match="session_id = '${sid}' AND (SELECT count(*) FROM sessions WHERE session_id = '${sid}') = 1"
			fi

			# If the transcript is gone, check for a cost snapshot written by
			# the Stop hook. This covers sessions where rollup never ran while
			# the transcript existed (short sessions, cleanup races).
			snapshot="${METRICS_DIR}/.cost_snapshot_${cost_key}"
			cursor="${METRICS_DIR}/.cost_cursor_${cost_key}"
			if [ ! -f "$tp" ]; then
				if [ -f "$snapshot" ]; then
					if persist_session_cost "$session_match" <"$snapshot" >/dev/null; then
						rm -f "$snapshot" "$cursor" 2>/dev/null || true
					else
						printf '%s\t%s\t%s\n' "$sid" "$tp" "$host" >>"$KEEP_FILE"
					fi
				else
					rm -f "$cursor" 2>/dev/null || true
				fi
				continue
			fi

			# Aggregate tokens and compute per-entry cost to handle mixed-model sessions.
			if ! aggregated=$(_transcript_usage <"$tp" 2>/dev/null) || [ -z "$aggregated" ]; then
				printf '%s\t%s\t%s\n' "$sid" "$tp" "$host" >>"$KEEP_FILE"
				continue
			fi
			if ended=$(persist_session_cost "$session_match" <<<"$aggregated"); then
				rm -f "$snapshot" "$cursor" 2>/dev/null || true
				[ "$ended" = 1 ] && continue
			fi

			printf '%s\t%s\t%s\n' "$sid" "$tp" "$host" >>"$KEEP_FILE"
		done <"$WORK_FILE"
		rm -f "$WORK_FILE" 2>/dev/null || true

		# Merge surviving entries back. A new .transcript_paths may have been
		# created by session-start.sh while we were processing — append to it.
		if [ -s "$KEEP_FILE" ]; then
			cat "$KEEP_FILE" >>"$TRANSCRIPT_PATHS_FILE" 2>/dev/null || true
			harden_private_file "$TRANSCRIPT_PATHS_FILE"
		fi
		rm -f "$KEEP_FILE" 2>/dev/null || true
	fi
fi
