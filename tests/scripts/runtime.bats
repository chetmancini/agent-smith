#!/usr/bin/env bats

setup() {
	load '../setup_suite'
	export HOME="$BATS_TEST_TMPDIR/home"
	export AGENT_METRICS_ENABLED=1 AUTO_ANALYZE_ENABLED=0
	unset AGENT_SMITH_RUNTIME AGENT_SMITH_BLOOD_BIN METRICS_DIR
	mkdir -p "$HOME"
	cli="$PROJECT_ROOT/agent-smith"
	log="$HOME/.config/agent-smith/events.jsonl"
	cd "$BATS_TEST_TMPDIR"
}

@test "checkout selects Blood without Bun and does not search the caller's directory" {
	mkdir -p agent-smith-blood
	printf '#!/bin/sh\nexit 17\n' > agent-smith-blood/agent-smith
	chmod +x agent-smith-blood/agent-smith
	export APP_BUN=/no/bun
	[ "$("$cli" --runtime)" = blood ]
	[ "$("$cli" --version)" = "agent-smith $(cat "$PROJECT_ROOT/VERSION") (Blood)" ]
	printf '%s\n' '{"session_id":"demo","cwd":"/tmp/site"}' | bash "$HOOKS_DIR/session-start.sh"
	[ "$(jq -r .event_type "$log")" = session_start ]
	[ "$("$cli" rollup --json | jq .ingestedEvents)" = 1 ]
	[ ! -e "$HOME/.config/agent-smith-blood" ]
}

@test "TypeScript and Blood exchange a partial record and resume one SQLite cursor" {
	export AGENT_SMITH_RUNTIME=typescript AGENT_SMITH_BLOOD_BIN="/missing/binary"
	[ "$("$cli" --runtime)" = typescript ]
	"$cli" emit session_start --session-id old --tool codex --metadata '{"cwd":"/tmp/site"}' >/dev/null
	printf '%s' '{"ts":"2026-01-01T00:00:00Z","session_id":"old","tool":"codex",' >> "$log"
	first=$("$cli" rollup --json)
	[ "$(jq .ingestedEvents <<<"$first")" = 1 ]
	unset AGENT_SMITH_BLOOD_BIN
	export AGENT_SMITH_RUNTIME=blood
	[ "$("$cli" rollup --json | jq .nextOffset)" = "$(jq .nextOffset <<<"$first")" ]
	printf '%s\n' '"event_type":"tool_failure","metadata":{}}' >> "$log"
	[ "$("$cli" rollup --json | jq .ingestedEvents)" = 1 ]
	"$cli" emit session_end --tool codex --session-id old >/dev/null
	export AGENT_SMITH_RUNTIME=typescript
	[ "$("$cli" rollup --json | jq .ingestedEvents)" = 1 ]
	bash "$PROJECT_ROOT/scripts/metrics-rollup.sh"
	[ ! -s "$log" ]
	unset AGENT_SMITH_RUNTIME
	[ "$("$cli" report --format json | jq .totalEvents)" = 3 ]
	[ "$(sqlite3 "$HOME/.config/agent-smith/rollup.db" 'SELECT event_count,failure_count FROM sessions')" = "3|1" ]
}

@test "unbuilt checkout falls back automatically and strict CLI selection fails clearly" {
	local checkout="$BATS_TEST_TMPDIR/unbuilt checkout"
	mkdir -p "$checkout/scripts/lib"
	cp "$cli" "$checkout/"
	cp "$PROJECT_ROOT/scripts/lib/runtime.sh" "$checkout/scripts/lib/"
	ln -s "$PROJECT_ROOT/agent-smith-app" "$checkout/agent-smith-app"
	cp -R "$PROJECT_ROOT/hooks" "$checkout/"
	[ "$("$checkout/agent-smith" --runtime)" = typescript ]
	printf '%s\n' '{"session_id":"before"}' | bash "$checkout/hooks/session-start.sh"
	[ "$("$checkout/agent-smith" rollup --json | jq .ingestedEvents)" = 1 ]
	run env AGENT_SMITH_RUNTIME=blood "$checkout/agent-smith" paths
	[ "$status" -ne 0 ]
	[[ "$output" == *"make blood-build"* ]]
	run env AGENT_SMITH_RUNTIME=typo "$cli" paths
	[ "$status" -ne 0 ]
}

@test "explicit binary paths can contain spaces and failed writes are never replayed" {
	export AGENT_SMITH_BLOOD_BIN="$BATS_TEST_TMPDIR/selected binary"
	cat > "$AGENT_SMITH_BLOOD_BIN" <<'SH'
#!/bin/bash
printf '%s\n' "$*" >> "$HOME/calls"
exit 7
SH
	chmod +x "$AGENT_SMITH_BLOOD_BIN"
	run "$cli" emit session_start
	[ "$status" = 7 ]
	printf '%s\n' '{"session_id":"demo"}' | bash "$HOOKS_DIR/session-start.sh"
	[ "$(cat "$HOME/calls")" = $'emit session_start\nhook session-start' ]
	[ ! -f "$log" ]
	export AGENT_SMITH_RUNTIME=typescript
	printf '%s\n' '{"session_id":"demo"}' | bash "$HOOKS_DIR/session-start.sh"
	[ "$(jq -r .event_type "$log")" = session_start ]
}

@test "sourcing metrics never dispatches or exits a caller with a hook filename" {
	cat > session-start.sh <<'SH'
#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$1"
source "$SCRIPT_DIR/lib/metrics.sh"
declare -F emit_metric
SH
	run bash session-start.sh "$HOOKS_DIR" </dev/null
	[ "$status" = 0 ]
	[ "$output" = emit_metric ]
	[ ! -f "$log" ]
}

@test "post-edit hooks find a runner and tests above the working directory" {
	local project runtime file
	mkdir -p repo/src repo/tests bin
	project="$(cd repo && pwd -P)"
	printf '{}\n' > repo/package.json
	touch repo/vitest.config.ts repo/src/item.ts repo/tests/item.test.ts
	cat > bin/npx <<'SH'
#!/bin/bash
pwd -P > "$HOME/runner-cwd"
printf '%s\n' "$@" > "$HOME/args"
SH
	chmod +x bin/npx
	export PATH="$PWD/bin:$PATH" AGENT_METRICS_ENABLED=0
	cd repo/src
	for runtime in typescript blood; do
		rm -f "$HOME/args" "$HOME/runner-cwd"
		printf '{"filePath":"%s/item.ts"}\n' "$project/src" | AGENT_SMITH_RUNTIME="$runtime" bash "$HOOKS_DIR/test-result.sh"
		grep -Fxq vitest "$HOME/args"
		grep -Fxq "$project/tests/item.test.ts" "$HOME/args"
		if [ "$runtime" = blood ]; then
			[ "$(cat "$HOME/runner-cwd")" = "$project" ]
		fi
	done

	# Both source and test paths must resolve inside the enclosing project.
	rm "$HOME/args" "$project/tests/item.test.ts"
	printf '{}\n' > "$HOME/package.json"
	touch "$HOME/vitest.config.ts" "$HOME/outside.ts" "$HOME/outside.test.ts"
	ln -s "$HOME/outside.test.ts" "$project/tests/item.test.ts"
	ln -s "$HOME/outside.ts" escaped.ts
	touch escaped.test.ts
	for file in item.ts escaped.ts "$HOME/outside.ts"; do
		printf '{"filePath":"%s"}\n' "$file" | AGENT_SMITH_RUNTIME=blood bash "$HOOKS_DIR/test-result.sh"
		[ ! -e "$HOME/args" ]
	done
}
