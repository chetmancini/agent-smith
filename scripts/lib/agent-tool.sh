#!/bin/bash

agent_smith_validate_tool_name() {
	case "$1" in
	claude | gemini | codex | opencode | pi | grok | antigravity) return 0 ;;
	*) return 1 ;;
	esac
}

agent_smith_supported_tools() {
	printf '%s\n' claude gemini codex opencode pi grok antigravity
}

agent_smith_claude_config_candidates() {
	cat <<EOF
${HOME}/.claude/settings.json
${HOME}/.claude/settings.local.json
$(pwd)/.claude/settings.json
$(pwd)/.claude/settings.local.json
EOF
}

agent_smith_tool_config_candidates() {
	case "$1" in
	claude)
		agent_smith_claude_config_candidates
		;;
	antigravity)
		printf '%s\n' "${HOME}/.gemini/antigravity-cli/settings.json"
		;;
	gemini)
		printf '%s\n' "${GEMINI_CLI_HOME:-${HOME}/.gemini}/settings.json"
		printf '%s\n' "$(pwd)/.gemini/settings.json"
		;;
	codex)
		printf '%s\n' "${CODEX_HOME:-${HOME}/.codex}/config.toml" "$(pwd)/.codex/config.toml"
		;;
	opencode)
		printf '%s\n' "${HOME}/.config/opencode/opencode.json" "$(pwd)/opencode.json"
		;;
	pi)
		printf '%s\n' "${HOME}/.pi/agent/settings.json"
		printf '%s\n' "$(pwd)/.pi/settings.json"
		;;
	grok)
		printf '%s\n' "${HOME}/.grok/config.toml"
		printf '%s\n' "$(pwd)/.grok/config.toml"
		;;
	*)
		return 1
		;;
	esac
}

agent_smith_first_existing_tool_config() {
	local tool="$1"
	local candidate

	while IFS= read -r candidate; do
		[ -n "$candidate" ] || continue
		if [ -f "$candidate" ]; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done <<EOF
$(agent_smith_tool_config_candidates "$tool")
EOF

	return 1
}

agent_smith_tool_has_config() {
	local tool="$1"

	agent_smith_first_existing_tool_config "$tool" >/dev/null
}

agent_smith_detect_tool() {
	local explicit_tool="${1:-}"
	local tool binary configured="" installed=""
	local config_count=0
	local cli_count=0

	if [ -n "$explicit_tool" ]; then
		if agent_smith_validate_tool_name "$explicit_tool"; then
			printf '%s\n' "$explicit_tool"
			return 0
		fi
		echo "Error: unsupported tool '$explicit_tool' (expected claude, gemini, codex, opencode, pi, grok, or antigravity)" >&2
		return 1
	fi

	if [ -n "${AGENT_SMITH_TOOL:-}" ]; then
		if agent_smith_validate_tool_name "${AGENT_SMITH_TOOL}"; then
			printf '%s\n' "${AGENT_SMITH_TOOL}"
			return 0
		fi
		echo "Error: unsupported AGENT_SMITH_TOOL '${AGENT_SMITH_TOOL}'" >&2
		return 1
	fi

	while IFS= read -r tool; do
		if agent_smith_tool_has_config "$tool"; then
			configured="$tool"
			config_count=$((config_count + 1))
		fi
		binary="$tool"
		if [ "$tool" = "antigravity" ]; then
			binary="agy"
		fi
		if command -v "$binary" >/dev/null 2>&1; then
			installed="$tool"
			cli_count=$((cli_count + 1))
		fi
	done <<EOF
$(agent_smith_supported_tools)
EOF
	if [ "$config_count" -eq 1 ]; then
		printf '%s\n' "$configured"
		return 0
	fi
	if [ "$cli_count" -eq 1 ]; then
		printf '%s\n' "$installed"
		return 0
	fi

	echo "Error: unable to infer which agent to inspect. Set AGENT_SMITH_TOOL=claude, AGENT_SMITH_TOOL=gemini, AGENT_SMITH_TOOL=codex, AGENT_SMITH_TOOL=opencode, AGENT_SMITH_TOOL=pi, AGENT_SMITH_TOOL=grok, or AGENT_SMITH_TOOL=antigravity." >&2
	return 1
}

agent_smith_schema_url() {
	case "$1" in
	claude) printf '%s\n' 'https://json.schemastore.org/claude-code-settings.json' ;;
	antigravity) printf '%s\n' 'https://antigravity.google/schemas/v1/settings.json' ;;
	gemini) printf '%s\n' 'https://raw.githubusercontent.com/google-gemini/gemini-cli/main/schemas/settings.schema.json' ;;
	codex) printf '%s\n' 'https://developers.openai.com/codex/config-schema.json' ;;
	opencode) printf '%s\n' 'https://opencode.ai/config.json' ;;
	pi) printf '%s\n' 'bundled://schemas/pi-settings.schema.json' ;;
	grok) printf '%s\n' 'bundled://schemas/grok-config.schema.json' ;;
	*)
		echo "Error: unsupported tool '$1'" >&2
		return 1
		;;
	esac
}

agent_smith_schema_cache_path() {
	case "$1" in
	claude) printf '%s\n' "${HOME}/.config/agent-smith/schemas/claude-code-settings.schema.json" ;;
	antigravity) printf '%s\n' "${HOME}/.config/agent-smith/schemas/antigravity-cli-settings.schema.json" ;;
	gemini) printf '%s\n' "${HOME}/.config/agent-smith/schemas/gemini-cli-settings.schema.json" ;;
	codex) printf '%s\n' "${HOME}/.config/agent-smith/schemas/codex-config.schema.json" ;;
	opencode) printf '%s\n' "${HOME}/.config/agent-smith/schemas/opencode-config.schema.json" ;;
	pi) printf '%s\n' "${HOME}/.config/agent-smith/schemas/pi-settings.schema.json" ;;
	grok) printf '%s\n' "${HOME}/.config/agent-smith/schemas/grok-config.schema.json" ;;
	*)
		echo "Error: unsupported tool '$1'" >&2
		return 1
		;;
	esac
}

agent_smith_models_dev_schema_cache_path() {
	printf '%s\n' "${HOME}/.config/agent-smith/schemas/models-dev-model.schema.json"
}

agent_smith_schema_metadata_path() {
	case "$1" in
	claude) printf '%s\n' "${HOME}/.config/agent-smith/schemas/claude-code-settings.schema.metadata.json" ;;
	antigravity) printf '%s\n' "${HOME}/.config/agent-smith/schemas/antigravity-cli-settings.schema.metadata.json" ;;
	gemini) printf '%s\n' "${HOME}/.config/agent-smith/schemas/gemini-cli-settings.schema.metadata.json" ;;
	codex) printf '%s\n' "${HOME}/.config/agent-smith/schemas/codex-config.schema.metadata.json" ;;
	opencode) printf '%s\n' "${HOME}/.config/agent-smith/schemas/opencode-config.schema.metadata.json" ;;
	pi) printf '%s\n' "${HOME}/.config/agent-smith/schemas/pi-settings.schema.metadata.json" ;;
	grok) printf '%s\n' "${HOME}/.config/agent-smith/schemas/grok-config.schema.metadata.json" ;;
	*)
		echo "Error: unsupported tool '$1'" >&2
		return 1
		;;
	esac
}

agent_smith_tool_label() {
	case "$1" in
	claude) printf '%s\n' 'Claude Code' ;;
	antigravity) printf '%s\n' 'Antigravity CLI' ;;
	gemini) printf '%s\n' 'Gemini CLI' ;;
	codex) printf '%s\n' 'Codex' ;;
	opencode) printf '%s\n' 'OpenCode' ;;
	pi) printf '%s\n' 'Pi' ;;
	grok) printf '%s\n' 'Grok' ;;
	*)
		echo "Error: unsupported tool '$1'" >&2
		return 1
		;;
	esac
}

agent_smith_cli_bin() {
	case "$1" in
	claude) printf '%s\n' "${AGENT_CLI:-claude}" ;;
	antigravity) printf '%s\n' "${AGENT_CLI:-agy}" ;;
	gemini) printf '%s\n' "${AGENT_CLI:-gemini}" ;;
	codex) printf '%s\n' "${AGENT_CLI:-codex}" ;;
	opencode) printf '%s\n' "${AGENT_CLI:-opencode}" ;;
	pi) printf '%s\n' "${AGENT_CLI:-pi}" ;;
	grok) printf '%s\n' "${AGENT_CLI:-grok}" ;;
	*)
		echo "Error: unsupported tool '$1'" >&2
		return 1
		;;
	esac
}
