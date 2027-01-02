#!/bin/bash

# Load only repository metadata. Resolve user paths when discovery runs.
AGENT_SMITH_HOSTS="$(jq -er '
	to_entries[] | .key as $tool | .value |
	[$tool, .label, (.cliLabel // .label), .binary, .schema, .remote, .draft, .home, .homeEnv, (.project // "-"), (.configs | join(","))]
	| join("|")
' "${BASH_SOURCE[0]%/*}/agent-hosts.json")"

agent_smith_host_field() {
	local tool label cli_label binary schema remote draft home home_env project configs
	while IFS="|" read -r tool label cli_label binary schema remote draft home home_env project configs; do
		[ "$1" = "$tool" ] || continue
		case "$2" in
		binary) printf '%s\n' "$binary" ;;
		label) printf '%s\n' "$label" ;;
		cli_label) printf '%s\n' "$cli_label" ;;
		schema) printf '%s\n' "$schema" ;;
		url) printf '%s\n' "${remote:-bundled://schemas/$schema.schema.json}" ;;
		draft) printf '%s\n' "$draft" ;;
		configs)
			local dir="${HOME}/$home" file
			local -a files
			if [ -n "$home_env" ]; then dir="${!home_env:-$dir}"; fi
			IFS=, read -r -a files <<<"$configs"
			for file in "${files[@]}"; do printf '%s\n' "$dir/$file"; done
			if [ "$project" != "-" ]; then
				for file in "${files[@]}"; do printf '%s\n' "$PWD/${project:+$project/}$file"; done
			fi
			;;
		*) return 1 ;;
		esac
		return 0
	done <<<"$AGENT_SMITH_HOSTS"
	return 1
}

agent_smith_validate_tool_name() {
	agent_smith_host_field "$1" binary >/dev/null
}

agent_smith_supported_tools() {
	local tool
	while IFS="|" read -r tool _; do
		printf '%s\n' "$tool"
	done <<<"$AGENT_SMITH_HOSTS"
}

agent_smith_tool_config_candidates() {
	agent_smith_host_field "$1" configs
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
		if agent_smith_first_existing_tool_config "$tool" >/dev/null; then
			configured="$tool"
			config_count=$((config_count + 1))
		fi
		binary="$(agent_smith_host_field "$tool" binary)"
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

agent_smith_schema_cache_path() {
	local schema
	schema="$(agent_smith_host_field "$1" schema)" || return 1
	printf '%s\n' "${HOME}/.config/agent-smith/schemas/$schema.schema.json"
}

agent_smith_models_dev_schema_cache_path() {
	printf '%s\n' "${HOME}/.config/agent-smith/schemas/models-dev-model.schema.json"
}

agent_smith_tool_label() {
	agent_smith_host_field "$1" label
}

agent_smith_cli_bin() {
	if [ -n "${AGENT_CLI:-}" ]; then
		agent_smith_validate_tool_name "$1" || return 1
		printf '%s\n' "$AGENT_CLI"
	else
		agent_smith_host_field "$1" binary
	fi
}
