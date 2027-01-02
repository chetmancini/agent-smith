#!/usr/bin/env bats

setup() {
	load '../setup_suite'
	export TEST_TMPDIR
	TEST_TMPDIR="$(mktemp -d)"
}

teardown() {
	rm -rf "$TEST_TMPDIR"
}

create_fake_git() {
	local fakebin="$1"
	mkdir -p "$fakebin"
	cat >"${fakebin}/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

printf '%s\n' "$*" >> "${FAKE_GIT_LOG}"

case "$1" in
symbolic-ref)
	[[ "$*" == "symbolic-ref --quiet HEAD" ]]
	branch="${FAKE_GIT_BRANCH-refs/heads/main}"
	[[ -n "$branch" ]] || exit 1
	printf '%s\n' "$branch"
	;;
diff)
	if [[ "${FAKE_GIT_DIRTY:-0}" == "1" ]]; then
		exit 1
	fi
	exit 0
	;;
fetch)
	if [[ "${FAKE_GIT_FETCH_FAIL:-0}" == "1" ]]; then
		exit 1
	fi
	exit 0
	;;
rev-parse)
	if [[ "${2:-}" == "--verify" && "${3:-}" == "--quiet" ]]; then
		ref="${4:-}"
		case "$ref" in
		refs/heads/main)
			[[ -n "${FAKE_GIT_LOCAL_MAIN:-}" ]]
			exit
			;;
		v*)
			[[ "${FAKE_GIT_TAG_EXISTS:-0}" == "1" ]]
			exit
			;;
		*)
			exit 1
			;;
		esac
	fi

	ref="${2:-}"
	case "$ref" in
	refs/heads/main)
		printf '%s\n' "${FAKE_GIT_LOCAL_MAIN:-}"
		;;
	refs/remotes/origin/main)
		printf '%s\n' "${FAKE_GIT_REMOTE_MAIN:-}"
		;;
	HEAD)
		printf '%s\n' "${FAKE_GIT_HEAD:-}"
		;;
	*)
		exit 0
		;;
	esac
	;;
add|commit|tag|push)
	exit 0
	;;
*)
	echo "unexpected git command: $*" >&2
	exit 99
	;;
esac
EOF
	chmod 700 "${fakebin}/git"
}

create_fake_gh() {
	local fakebin="$1"
	mkdir -p "$fakebin"
	cat >"${fakebin}/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_GH_LOG}"
exit 0
EOF
	chmod 700 "${fakebin}/gh"
}

create_fake_make() {
	local fakebin="$1"
	mkdir -p "$fakebin"
	cat >"${fakebin}/make" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_MAKE_LOG}"
exit "${FAKE_MAKE_EXIT_CODE:-0}"
EOF
	chmod 700 "${fakebin}/make"
}

create_release_repo() {
	local repo="$1"
	mkdir -p "${repo}/scripts"
	cp "${PROJECT_ROOT}/scripts/release.sh" "${repo}/scripts/release.sh"
cat >"${repo}/scripts/set-version.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_SET_VERSION_LOG}"
exit "${FAKE_SET_VERSION_EXIT_CODE:-0}"
EOF
	chmod 700 "${repo}/scripts/release.sh" "${repo}/scripts/set-version.sh"
}

prepare_release() {
	local fakebin="${TEST_TMPDIR}/fakebin"
	create_release_repo "${TEST_TMPDIR}/repo"
	create_fake_git "$fakebin"
	create_fake_gh "$fakebin"
	create_fake_make "$fakebin"
	export PATH="$fakebin:$PATH"
	export FAKE_GIT_LOG="${TEST_TMPDIR}/git.log" FAKE_GH_LOG="${TEST_TMPDIR}/gh.log"
	export FAKE_MAKE_LOG="${TEST_TMPDIR}/make.log" FAKE_SET_VERSION_LOG="${TEST_TMPDIR}/set-version.log"
	export FAKE_GIT_LOCAL_MAIN=abc123 FAKE_GIT_REMOTE_MAIN=abc123 FAKE_GIT_HEAD=abc123
}

assert_release_rejected() {
	[ "$status" -eq 1 ]
	[[ "$output" == *"$1"* ]]
	[ ! -e "$FAKE_MAKE_LOG" ]
	[ ! -e "$FAKE_GH_LOG" ]
	[ ! -e "$FAKE_SET_VERSION_LOG" ]
	if [[ -e "$FAKE_GIT_LOG" ]]; then
		run grep -E '^(add|commit|tag|push) ' "$FAKE_GIT_LOG"
		[ "$status" -eq 1 ]
	fi
}

@test "release rejects a different branch at the same commit as main" {
	prepare_release
	export FAKE_GIT_BRANCH=refs/heads/topic
	run /bin/bash "$TEST_TMPDIR/repo/scripts/release.sh" 1.2.3
	assert_release_rejected "Release must run from the up-to-date main branch."
}

@test "release rejects detached HEAD at the same commit as main" {
	prepare_release
	export FAKE_GIT_BRANCH=""
	run /bin/bash "$TEST_TMPDIR/repo/scripts/release.sh" 1.2.3
	assert_release_rejected "Release must run from the up-to-date main branch."
}

@test "release rejects versions the upgrader cannot parse before running tests" {
	prepare_release
	local version
	for version in 1.2.3-rc.1 1.2.3+build 1.2 1.2.3.4 01.2.3 1.02.3 1.2.03 \
		18446744073709551616.2.3 1.18446744073709551616.3 1.2.100000000000000000000; do
		run /bin/bash "$TEST_TMPDIR/repo/scripts/release.sh" "$version"
		assert_release_rejected "Expected a stable major.minor.patch release"
		[ ! -e "$FAKE_GIT_LOG" ]
	done
}

@test "release accepts zero and the largest unsigned 64-bit version component" {
	prepare_release
	local version
	for version in 0.0.0 18446744073709551615.2.3; do
		run /bin/bash "$TEST_TMPDIR/repo/scripts/release.sh" "$version"
		[ "$status" -eq 0 ]
		grep -Fx "release create v$version --generate-notes" "$FAKE_GH_LOG"
	done
}

@test "release aborts before mutations when local main is stale" {
	local repo fakebin
	repo="${TEST_TMPDIR}/repo"
	fakebin="${TEST_TMPDIR}/fakebin"
	local git_log gh_log make_log set_version_log
	git_log="${TEST_TMPDIR}/git.log"
	gh_log="${TEST_TMPDIR}/gh.log"
	make_log="${TEST_TMPDIR}/make.log"
	set_version_log="${TEST_TMPDIR}/set-version.log"

	create_release_repo "$repo"
	create_fake_git "$fakebin"
	create_fake_gh "$fakebin"
	create_fake_make "$fakebin"

	run env \
		PATH="${fakebin}:$PATH" \
		FAKE_GIT_LOG="${git_log}" \
		FAKE_GH_LOG="${gh_log}" \
		FAKE_MAKE_LOG="${make_log}" \
		FAKE_SET_VERSION_LOG="${set_version_log}" \
		FAKE_GIT_LOCAL_MAIN=abc123 \
		FAKE_GIT_REMOTE_MAIN=def456 \
		FAKE_GIT_HEAD=abc123 \
		bash "${repo}/scripts/release.sh" 1.2.3

	[ "$status" -eq 1 ]
	[[ "$output" == *"Local main does not match origin/main; aborting release."* ]]
	[[ "$(cat "${git_log}")" == *"fetch --quiet origin main"* ]]
	[ ! -e "${gh_log}" ]
	[ ! -e "${set_version_log}" ]
}

@test "release aborts before mutations when HEAD is not up-to-date main" {
	local repo fakebin
	repo="${TEST_TMPDIR}/repo"
	fakebin="${TEST_TMPDIR}/fakebin"
	local git_log gh_log make_log set_version_log
	git_log="${TEST_TMPDIR}/git.log"
	gh_log="${TEST_TMPDIR}/gh.log"
	make_log="${TEST_TMPDIR}/make.log"
	set_version_log="${TEST_TMPDIR}/set-version.log"

	create_release_repo "$repo"
	create_fake_git "$fakebin"
	create_fake_gh "$fakebin"
	create_fake_make "$fakebin"

	run env \
		PATH="${fakebin}:$PATH" \
		FAKE_GIT_LOG="${git_log}" \
		FAKE_GH_LOG="${gh_log}" \
		FAKE_MAKE_LOG="${make_log}" \
		FAKE_SET_VERSION_LOG="${set_version_log}" \
		FAKE_GIT_LOCAL_MAIN=abc123 \
		FAKE_GIT_REMOTE_MAIN=abc123 \
		FAKE_GIT_HEAD=def456 \
		bash "${repo}/scripts/release.sh" 1.2.3

	[ "$status" -eq 1 ]
	[[ "$output" == *"Release must run from the up-to-date main branch."* ]]
	[[ "$(cat "${git_log}")" == *"fetch --quiet origin main"* ]]
	[ ! -e "${gh_log}" ]
	[ ! -e "${make_log}" ]
	[ ! -e "${set_version_log}" ]
}

@test "release aborts before mutations when release tests fail" {
	local repo fakebin
	repo="${TEST_TMPDIR}/repo"
	fakebin="${TEST_TMPDIR}/fakebin"
	local git_log gh_log make_log set_version_log
	git_log="${TEST_TMPDIR}/git.log"
	gh_log="${TEST_TMPDIR}/gh.log"
	make_log="${TEST_TMPDIR}/make.log"
	set_version_log="${TEST_TMPDIR}/set-version.log"

	create_release_repo "$repo"
	create_fake_git "$fakebin"
	create_fake_gh "$fakebin"
	create_fake_make "$fakebin"

	run env \
		PATH="${fakebin}:$PATH" \
		FAKE_GIT_LOG="${git_log}" \
		FAKE_GH_LOG="${gh_log}" \
		FAKE_MAKE_LOG="${make_log}" \
		FAKE_MAKE_EXIT_CODE=1 \
		FAKE_SET_VERSION_LOG="${set_version_log}" \
		FAKE_GIT_LOCAL_MAIN=abc123 \
		FAKE_GIT_REMOTE_MAIN=abc123 \
		FAKE_GIT_HEAD=abc123 \
		bash "${repo}/scripts/release.sh" 1.2.3

	[ "$status" -eq 1 ]
	[[ "$(cat "${make_log}")" == *"release-test"* ]]
	[[ "$(cat "${make_log}")" != *"pre-push"* ]]
	[ ! -e "${gh_log}" ]
	[ ! -e "${set_version_log}" ]
}

@test "set-version updates the Grok plugin when the release version changes" {
	local repo="${TEST_TMPDIR}/repo" manifest
	mkdir -p "$repo/scripts"
	cp "$PROJECT_ROOT/scripts/set-version.sh" "$repo/scripts/"
	for manifest in .claude-plugin/{plugin,marketplace}.json .agents/plugins/marketplace.json \
		.codex-plugin/plugin.json gemini-extension/gemini-extension.json grok-plugin/plugin.json \
		agent-smith-app/package.json opencode-plugin/package.json; do
		mkdir -p "$repo/${manifest%/*}"
		cp "$PROJECT_ROOT/$manifest" "$repo/$manifest"
	done
	run bash "$repo/scripts/set-version.sh" 1.2.3-rc.1
	[ "$status" -eq 0 ]
	[ "$(jq -r .version "$repo/grok-plugin/plugin.json")" = "1.2.3-rc.1" ]
}

@test "release runs release tests and stages the Codex marketplace and Grok plugin manifests" {
	local repo fakebin
	repo="${TEST_TMPDIR}/repo"
	fakebin="${TEST_TMPDIR}/fakebin"
	local git_log gh_log make_log set_version_log
	git_log="${TEST_TMPDIR}/git.log"
	gh_log="${TEST_TMPDIR}/gh.log"
	make_log="${TEST_TMPDIR}/make.log"
	set_version_log="${TEST_TMPDIR}/set-version.log"

	create_release_repo "$repo"
	create_fake_git "$fakebin"
	create_fake_gh "$fakebin"
	create_fake_make "$fakebin"

	run env \
		PATH="${fakebin}:$PATH" \
		FAKE_GIT_LOG="${git_log}" \
		FAKE_GH_LOG="${gh_log}" \
		FAKE_MAKE_LOG="${make_log}" \
		FAKE_SET_VERSION_LOG="${set_version_log}" \
		FAKE_GIT_LOCAL_MAIN=abc123 \
		FAKE_GIT_REMOTE_MAIN=abc123 \
		FAKE_GIT_HEAD=abc123 \
		bash "${repo}/scripts/release.sh" 1.2.3

	[ "$status" -eq 0 ]
	[[ "$(cat "${make_log}")" == *"release-test"* ]]
	[[ "$(cat "${make_log}")" != *"pre-push"* ]]
	[[ "$(cat "${git_log}")" == *".agents/plugins/marketplace.json"* ]]
	[[ "$(cat "${git_log}")" == *"grok-plugin/plugin.json"* ]]
	[[ "$(cat "${set_version_log}")" == *"1.2.3"* ]]
	[[ "$(cat "${gh_log}")" == *"release create v1.2.3 --generate-notes"* ]]
}

# Exercise the exact release-only shell steps with fake GitHub responses.
release_step() {
	bun -e '
		const [file, job, id] = process.argv.slice(1);
		const workflow = Bun.YAML.parse(await Bun.file(file).text());
		process.stdout.write(workflow.jobs[job].steps.find(step => step.id === id).run);
	' "$PROJECT_ROOT/.github/workflows/tests.yml" "$1" "$2"
}

@test "binary release requires a checkout matching the tagged VERSION" {
	local check
	check="$(release_step blood verify-release)"
	cd "$PROJECT_ROOT"
	export TAG GITHUB_SHA GITHUB_REF
	TAG="v$(cat VERSION)"
	GITHUB_SHA="$(git rev-parse HEAD)"
	GITHUB_REF="refs/tags/$TAG"

	run bash -ec "$check"
	[ "$status" -eq 0 ]
	run env TAG=v0.0.0-invalid GITHUB_REF=refs/tags/v0.0.0-invalid bash -ec "$check"
	[ "$status" -ne 0 ]
	run env GITHUB_SHA=other bash -ec "$check"
	[ "$status" -ne 0 ]
}

@test "binary uploads require complete matching archives and an unchanged release" {
	local publish archive target
	publish="$(release_step publish-binaries attach-binaries)"
	cd "$TEST_TMPDIR"
	export TAG=v1.2.3-rc.1 GITHUB_SHA=original RELEASE_ID=123 GH_REPO=test/repo GH_TOKEN=fake
	export PATH="$TEST_TMPDIR:$PATH"
	cat >gh <<'EOF'
#!/bin/bash
case "$1 $2" in
"api repos/test/repo/releases/tags/$TAG") cat release.json ;;
"api repos/test/repo/commits/refs/tags/$TAG") echo "${TAG_SHA:-original}" ;;
"release upload") printf '%s\n' "${@:3}" >uploaded ;;
*) exit 1 ;;
esac
EOF
	chmod 700 gh
	echo '{"id":123,"draft":false,"assets":[]}' >release.json
	for target in Darwin-arm64 Linux-x86_64 Linux-aarch64; do
		archive="agent-smith-${TAG#v}-$target.tar.gz"
		echo "$target" >"$archive"
		shasum -a 256 "$archive" >"$archive.sha256"
	done

	run env TAG_SHA=moved bash -c "$publish"
	[ "$status" -ne 0 ]
	run env RELEASE_ID=456 bash -c "$publish"
	[ "$status" -ne 0 ]
	echo corrupt >>"$archive"
	run bash -c "$publish"
	[ "$status" -ne 0 ]
	[ ! -e uploaded ]

	echo "$target" >"$archive"
	run bash -c "$publish"
	[ "$status" -eq 0 ]
	[ "$(head -n 1 uploaded)" = "$TAG" ]
	[ "$(tail -n +2 uploaded | sort)" = "$(printf '%s\n' agent-smith-*.tar.gz* | sort)" ]

	# A partial upload is resumable without clobbering published files.
	jq --arg name "$archive" --arg digest "sha256:$(shasum -a 256 "$archive" | cut -d' ' -f1)" \
		'.assets = [{$name, $digest}]' release.json >partial.json
	mv partial.json release.json
	run bash -c "$publish"
	[ "$status" -eq 0 ]
	[ "$(wc -l <uploaded)" -eq 6 ]
	run grep -Fx "$archive" uploaded
	[ "$status" -eq 1 ]
}
