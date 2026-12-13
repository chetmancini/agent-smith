#!/bin/bash
# Metrics rollup: process JSONL events into SQLite for querying
# Usage: metrics-rollup.sh [--rotate-at-mb N]
# Supports incremental ingestion by atomically claiming the live events file
# into per-run processing batches before ingest.

set -euo pipefail

METRICS_DIR="${METRICS_DIR:-${HOME}/.config/agent-smith}"
DB_FILE="${METRICS_DIR}/rollup.db"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/metrics-db.sh
source "${SCRIPT_DIR}/lib/metrics-db.sh"

harden_private_file() {
	local path="$1"
	[ -e "$path" ] || return 0
	chmod 600 "$path" 2>/dev/null || true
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
# Cost is calculated here (not in hooks) because the Stop hook fires on every
# turn, and re-parsing the growing transcript each time would be expensive.
# session-start.sh persists session_id + transcript_path pairs.
#
# Transcripts grow during a session, so rollup may run multiple times before
# a session ends (e.g., via analyze-trigger). We always recalculate cost from
# the current transcript contents — later runs pick up new turns. Entries are
# kept in .transcript_paths until the transcript file disappears (session ended
# and cleanup occurred) or a configurable age threshold is reached.
TRANSCRIPT_PATHS_FILE="${METRICS_DIR}/.transcript_paths"
if [ -f "$TRANSCRIPT_PATHS_FILE" ] && command -v jq >/dev/null 2>&1; then
	# Source metrics.sh for _estimate_cost
	# shellcheck source=hooks/lib/metrics.sh
	source "${SCRIPT_DIR}/../hooks/lib/metrics.sh"

	# Atomically claim the file so concurrent session-start.sh appends go to
	# a fresh .transcript_paths instead of the one we're processing.
	# If another rollup already claimed it, skip this pass — the winner will
	# process the data, and the next run will pick up anything new.
	WORK_FILE="${TRANSCRIPT_PATHS_FILE}.processing.$$"
	mv -n "$TRANSCRIPT_PATHS_FILE" "$WORK_FILE" 2>/dev/null || {
		# Claim failed — another process got it first, or file vanished.
		# Nothing to process this pass.
		WORK_FILE=""
	}
	if ! { [ -n "$WORK_FILE" ] && [ -f "$WORK_FILE" ]; }; then
		# Claim failed — another rollup process got it first, or file vanished.
		# Nothing to process; the winner handles this pass.
		:
	else

		# Track entries to keep (transcript still exists)
		KEEP_FILE="${TRANSCRIPT_PATHS_FILE}.keep"
		: >"$KEEP_FILE" 2>/dev/null || true

		# Older rows omit the tool. Only attribute those when the id is unambiguous.
		while IFS=$'\t' read -r sid tp host; do
			[ -n "$sid" ] && [ -n "$tp" ] || continue
			[[ "$sid" =~ ^[a-zA-Z0-9_-]+$ && "$host" =~ ^[a-zA-Z0-9_-]*$ ]] || continue
			cost_key=$(metrics_cost_key "$sid" "$host")
			if [ -n "$host" ]; then
				session_match="session_id = '${sid}' AND tool = '${host}'"
			else
				session_match="session_id = '${sid}' AND (SELECT count(*) FROM sessions WHERE session_id = '${sid}') = 1"
			fi

			# If the transcript is gone, check for a cost snapshot written by
			# the Stop hook. This covers sessions where rollup never ran while
			# the transcript existed (short sessions, cleanup races).
			if [ ! -f "$tp" ]; then
				snapshot="${METRICS_DIR}/.cost_snapshot_${cost_key}"
				if [ -f "$snapshot" ]; then
					IFS=$'\t' read -r s_in s_out s_cr s_cc s_model s_turns s_cost <"$snapshot"
					sqlite3 "$DB_FILE" "
					UPDATE sessions SET
						input_tokens = ${s_in:-0},
						output_tokens = ${s_out:-0},
						cache_read_tokens = ${s_cr:-0},
						cache_create_tokens = ${s_cc:-0},
						estimated_cost_usd = ${s_cost:-0},
						model = '${s_model//\'/\'\'}',
						assistant_turns = ${s_turns:-0}
					WHERE ${session_match};
				" 2>/dev/null || true
					rm -f "$snapshot" 2>/dev/null || true
				fi
				continue
			fi

			# Aggregate tokens and compute per-entry cost to handle mixed-model sessions.
			# Each assistant turn's tokens are priced at its own model rate, then summed.
			aggregated=$(jq -s '
			[.[] | select(.type == "assistant" and .message.usage != null)] |
			{
				input_tokens: (map(.message.usage.input_tokens // 0) | add // 0),
				output_tokens: (map(.message.usage.output_tokens // 0) | add // 0),
				cache_read_input_tokens: (map(.message.usage.cache_read_input_tokens // 0) | add // 0),
				cache_creation_input_tokens: (map(.message.usage.cache_creation_input_tokens // 0) | add // 0),
				model: (last(.[].message.model) // "unknown"),
				assistant_turns: length,
				per_entry: [.[] | {
					input: (.message.usage.input_tokens // 0),
					output: (.message.usage.output_tokens // 0),
					cache_read: (.message.usage.cache_read_input_tokens // 0),
					cache_create: (.message.usage.cache_creation_input_tokens // 0),
					model: (.message.model // "unknown")
				}]
			}
		' "$tp" 2>/dev/null) || {
				printf '%s\t%s\t%s\n' "$sid" "$tp" "$host" >>"$KEEP_FILE"
				continue
			}

			turns=$(printf '%s' "$aggregated" | jq -r '.assistant_turns')
			if [ "$turns" -le 0 ] 2>/dev/null; then
				# No assistant turns yet — keep entry for next rollup
				printf '%s\t%s\t%s\n' "$sid" "$tp" "$host" >>"$KEEP_FILE"
				continue
			fi

			input_tok=$(printf '%s' "$aggregated" | jq -r '.input_tokens')
			output_tok=$(printf '%s' "$aggregated" | jq -r '.output_tokens')
			cache_read=$(printf '%s' "$aggregated" | jq -r '.cache_read_input_tokens')
			cache_create=$(printf '%s' "$aggregated" | jq -r '.cache_creation_input_tokens')
			model=$(printf '%s' "$aggregated" | jq -r '.model')

			# Sum cost per entry so mixed-model sessions are priced correctly
			cost=0
			while IFS=$'\t' read -r e_in e_out e_cr e_cc e_model; do
				entry_cost=$(_estimate_cost "$e_in" "$e_out" "$e_cr" "$e_cc" "$e_model")
				cost=$(awk "BEGIN { printf \"%.6f\", $cost + $entry_cost }")
			done < <(printf '%s' "$aggregated" | jq -r '.per_entry[] | [.input, .output, .cache_read, .cache_create, .model] | @tsv')

			# Update the sessions row — always overwrite with latest transcript state
			sqlite3 "$DB_FILE" "
			UPDATE sessions SET
				input_tokens = ${input_tok},
				output_tokens = ${output_tok},
				cache_read_tokens = ${cache_read},
				cache_create_tokens = ${cache_create},
				estimated_cost_usd = ${cost},
				model = '${model//\'/\'\'}',
				assistant_turns = ${turns}
			WHERE ${session_match};
		" 2>/dev/null || true

			# Cost is now durable in the DB. Clean up snapshot and cursor if they exist
			# (redundant now that DB has fresh transcript-based data).
			rm -f "${METRICS_DIR}/.cost_snapshot_${cost_key}" "${METRICS_DIR}/.cost_cursor_${cost_key}" 2>/dev/null || true

			# Keep entry while transcript still exists (for recalculation as session grows).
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

	fi # WORK_FILE claimed successfully
fi
