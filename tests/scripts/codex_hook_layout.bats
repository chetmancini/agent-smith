#!/usr/bin/env bats

setup() {
    load '../setup_suite'
}

@test "Codex uses a single repo-local hooks manifest" {
    [ -f "$PROJECT_ROOT/.codex/hooks.json" ]
    [ ! -e "$PROJECT_ROOT/hooks.json" ]
}

@test "Codex hook manifest does not use unsupported async hooks" {
    run grep -nE '"async"[[:space:]]*:[[:space:]]*true' "$PROJECT_ROOT/.codex/hooks.json"

    [ "$status" -eq 1 ]
}

@test "Codex plugin hooks resolve from a different project and emit a single session" {
    local manifest root command event
    manifest=$(jq -r '.hooks' "$PROJECT_ROOT/.codex-plugin/plugin.json")
    [ "$manifest" = "./.codex/hooks.json" ]
    root="$BATS_TEST_TMPDIR/plugin root"
    ln -s "$PROJECT_ROOT" "$root"
    export PLUGIN_ROOT="$root" METRICS_DIR="$BATS_TEST_TMPDIR/metrics" AUTO_ANALYZE_ENABLED=0
    cd "$BATS_TEST_TMPDIR"
    for event in SessionStart PreCompact SubagentStart SubagentStop Stop SessionEnd; do
        command=$(jq -er --arg event "$event" '.hooks[$event][0].hooks[0].command' "$root/$manifest")
        echo '{"session_id":"demo","agent_id":"agent","cwd":"/tmp/demo","trigger":"manual"}' | bash -c "$command"
    done
    jq -es 'length == 6 and (map(.tool) | unique == ["codex"]) and (map(.session_id) | unique | length == 1) and .[1].metadata.trigger == "manual" and .[-1].event_type == "session_end"' "$METRICS_DIR/events.jsonl"
}

@test "Codex tool attempts record the session and operation without command or path" {
    export PLUGIN_ROOT="$PROJECT_ROOT" METRICS_DIR="$BATS_TEST_TMPDIR/metrics"
    local command
    command=$(jq -er '.hooks.PreToolUse[0].hooks[0].command' "$PROJECT_ROOT/.codex/hooks.json")
    echo '{"session_id":"demo","tool_name":"Bash","tool_input":{"command":"secret","file_path":"private"}}' | bash -c "$command"
    jq -es 'length == 1 and .[0].tool == "codex" and .[0].event_type == "tool_attempt" and .[0].metadata.tool_name == "Bash" and (tostring | test("secret|private") | not)' "$METRICS_DIR/events.jsonl"
}
