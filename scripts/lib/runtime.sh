#!/bin/bash
# Only trust a binary beside these adapters, or an absolute user override.
# Select before execution. Retrying a failed command could duplicate a write.
agent_smith_select_runtime() {
	local root="$1" mode="${AGENT_SMITH_RUNTIME:-auto}"
	SMITH_NATIVE=""
	case "$mode" in
	typescript) return 0 ;;
	auto | blood) ;;
	*)
		printf 'Unknown AGENT_SMITH_RUNTIME %s (expected auto, blood or typescript)\n' "$mode" >&2
		return 2
		;;
	esac
	local binary="${AGENT_SMITH_BLOOD_BIN:-$root/agent-smith-blood/agent-smith}"
	if [[ "$binary" == /* && -f "$binary" && -x "$binary" ]]; then
		# Used by callers sourcing this file.
		# shellcheck disable=SC2034
		SMITH_NATIVE="$binary"
	elif [[ "$mode" == blood || -n "${AGENT_SMITH_BLOOD_BIN:-}" ]]; then
		printf 'Blood executable unavailable at %s. Run make blood-build or set AGENT_SMITH_RUNTIME=typescript.\n' "$binary" >&2
		return 1
	fi
}
