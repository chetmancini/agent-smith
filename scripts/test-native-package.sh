#!/bin/bash
# Exercise exactly the archive shipped to users. Run the extracted CLI with
# neither the source tree nor Bun, bash, jq or sqlite3 on its search path.
set -euo pipefail

archive="${1:?expected a native release archive}"
name="$(basename "$archive")"
(cd "$(dirname "$archive")" && shasum -a 256 -c "$name.sha256")
version="$(cat VERSION)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
tmp="$(cd "$tmp" && pwd -P)"
mkdir "$tmp/bin" "$tmp/home" "$tmp/work" "$tmp/empty"
tar -xzf "$archive" -C "$tmp/bin"
cd "$tmp/work"

smith() {
	env -i HOME="$tmp/home" PATH="$tmp/empty" "$tmp/bin/agent-smith" "$@"
}

test "$(smith --version)" = "agent-smith $version (Blood)"
test "$(smith --runtime)" = blood
smith emit session_start --tool pi --session-id sample >/dev/null
smith rollup --json | jq -e '.ingestedEvents == 1' >/dev/null
smith report --format json | jq -e '.totalEvents == 1' >/dev/null
smith dashboard --format html >activity.html
grep -q 'data:font/woff2;base64,' activity.html

# No host registrations or network requests are needed for offline setup.
smith install --help >/dev/null
if smith install --tool pi --tool codex 2>/dev/null; then
	echo "Expected multiple installer selections to fail" >&2
	exit 1
fi
test ! -e "$tmp/home/.local/share/agent-smith"
smith install >instructions.txt
grep -q 'agent-smith install --tool pi' instructions.txt
assets="$(smith install --json | jq -er .repoRoot)"
test -x "$assets/agent-smith-blood/agent-smith"
for manifest in .claude-plugin/plugin.json .codex-plugin/plugin.json gemini-extension/gemini-extension.json \
	grok-plugin/plugin.json opencode-plugin/package.json package.json; do
	jq -e --arg version "$version" '.version == $version' "$assets/$manifest" >/dev/null || {
		echo "Expected version $version in $manifest" >&2
		exit 1
	}
done
test ! -e "$tmp/home/.codex/config.toml"
test ! -e "$tmp/home/.pi/agent/settings.json"
smith doctor --json | jq -e --arg root "$assets" '.repoRoot == $root and (.hosts | length) == 7' >/dev/null
test ! -e "$tmp/home/.gemini/config/hooks.json"
smith install --tool antigravity --json | jq -e '.changed.hooks' >/dev/null
smith install-antigravity --json | jq -e '.changed.hooks == false' >/dev/null
for tool in pi grok; do
	smith refresh-schemas --tool "$tool" --json >/dev/null
done
smith install --tool pi --json | jq -e '.changed.settings' >/dev/null
smith install --tool pi --json | jq -e '.changed.settings == false' >/dev/null
echo "Verified $name with an isolated home and empty PATH"
