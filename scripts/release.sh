#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "${SCRIPT_DIR}/.." && pwd)

usage() {
	cat <<'EOF'
Usage:
  scripts/release.sh <version>

Example:
  scripts/release.sh 1.0.1
EOF
}

valid_release_version() {
	local LC_ALL=C component max=18446744073709551615
	local number='(0|[1-9][0-9]*)'
	[[ $1 =~ ^$number\.$number\.$number$ ]] || return 1

	for component in "${BASH_REMATCH[@]:1}"; do
		# Bash arithmetic is signed. Compare equal-length decimal strings in byte order.
		# shellcheck disable=SC2071
		if ((${#component} > ${#max})) || [[ ${#component} == "${#max}" && $component > $max ]]; then
			return 1
		fi
	done
}

if [[ $# -ne 1 ]]; then
	usage >&2
	exit 1
fi

version=$1
tag="v${version}"

if ! valid_release_version "$version"; then
	echo "Expected a stable major.minor.patch release with unsigned 64-bit numbers and no leading zeros." >&2
	exit 1
fi

cd "$REPO_ROOT"

if ! git diff --quiet || ! git diff --cached --quiet; then
	echo "Working tree must be clean before release." >&2
	echo "Commit or stash your current changes, then rerun make release VERSION=${version}." >&2
	exit 1
fi

if ! git rev-parse --verify --quiet refs/heads/main >/dev/null; then
	echo "Local main branch is required for releases." >&2
	echo "Run git fetch origin main && git checkout main, then rerun make release VERSION=${version}." >&2
	exit 1
fi

if ! git fetch --quiet origin main; then
	echo "Failed to refresh origin/main; aborting release." >&2
	exit 1
fi

local_main=$(git rev-parse refs/heads/main)
remote_main=$(git rev-parse refs/remotes/origin/main)
head_sha=$(git rev-parse HEAD)

if [[ $local_main != "$remote_main" ]]; then
	echo "Local main does not match origin/main; aborting release." >&2
	echo "Run git checkout main && git pull --ff-only origin main, then rerun make release VERSION=${version}." >&2
	exit 1
fi

if ! branch=$(git symbolic-ref --quiet HEAD) || [[ $branch != refs/heads/main || $head_sha != "$remote_main" ]]; then
	echo "Release must run from the up-to-date main branch." >&2
	echo "Run git checkout main && git pull --ff-only origin main, then rerun make release VERSION=${version}." >&2
	exit 1
fi

if git rev-parse --verify --quiet "$tag" >/dev/null; then
	echo "Tag already exists: $tag" >&2
	exit 1
fi

make release-test

if ! command -v gh >/dev/null 2>&1; then
	echo "gh CLI is required for releases." >&2
	exit 1
fi

gh auth status >/dev/null

"${SCRIPT_DIR}/set-version.sh" "$version"

git add \
	VERSION \
	.claude-plugin/plugin.json \
	.claude-plugin/marketplace.json \
	.agents/plugins/marketplace.json \
	.codex-plugin/plugin.json \
	gemini-extension/gemini-extension.json \
	grok-plugin/plugin.json \
	agent-smith-app/package.json \
	opencode-plugin/package.json

git commit -m "Release ${tag}"
git tag -a "$tag" -m "Release ${tag}"
git push origin HEAD
git push origin "$tag"
gh release create "$tag" --generate-notes

echo "Published ${tag}"
