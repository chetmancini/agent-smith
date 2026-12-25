#!/bin/bash
# Sourced only by hook entrypoints, with an explicit hook name. A native
# invocation consumes stdin and may emit events even if it subsequently fails.
if [[ -f "$SCRIPT_DIR/../scripts/lib/runtime.sh" ]]; then
	# shellcheck source=scripts/lib/runtime.sh
	source "$SCRIPT_DIR/../scripts/lib/runtime.sh"
	if agent_smith_select_runtime "$SCRIPT_DIR/.." && [[ -n "$SMITH_NATIVE" ]]; then
		case "$1" in
		analyze-trigger)
			export AGENT_SMITH_REPO_ROOT="${AGENT_SMITH_REPO_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
			"$SMITH_NATIVE" hook "$1" </dev/null >/dev/null 2>&1 || true
			;;
		vague-prompt)
			# Host parsers expect only hook JSON even if telemetry is unwritable.
			"$SMITH_NATIVE" hook "$1" 2>/dev/null || true
			;;
		*) "$SMITH_NATIVE" hook "$1" || true ;;
		esac
		exit 0
	fi
fi

# Standalone hook copies, unbuilt checkouts and the explicit shell fallback.
# shellcheck source=hooks/lib/metrics.sh
source "$SCRIPT_DIR/lib/metrics.sh"
