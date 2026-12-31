SHELL := /bin/bash

.DEFAULT_GOAL := quick-help

BATS ?= bats
AGENT_CLI ?=
MARKDOWNLINT ?= markdownlint
SHELLCHECK ?= shellcheck
SHFMT ?= shfmt
ACTIONLINT ?= actionlint
SESSIONS ?= 50
TOOL ?=
HELP_ASCII ?= 1
HELP_HEADER ?= assets/agent-smith-ascii-cp-437.txt
APP_BUN ?= bun
BLOOD ?= blood
APP_CLI = ./agent-smith
export APP_BUN
NATIVE_CLI := agent-smith-blood/agent-smith
DASHBOARD := agent-smith-app/src/lib/dashboard
NATIVE_SOURCES := $(wildcard agent-smith-blood/*.blood agent-smith-blood/*.c) agent-smith-blood/package.lock
HOST_ASSETS := .agents/plugins/marketplace.json .codex-plugin/plugin.json .codex/hooks.json .grok/hooks/hooks.json \
	.pi/extensions/agent-smith/index.ts .claude-plugin/plugin.json .claude-plugin/marketplace.json hooks/hooks.json \
	antigravity/hooks.json gemini-extension/gemini-extension.json gemini-extension/hooks/hooks.json \
	grok-plugin/plugin.json grok-plugin/hooks/hooks.json assets/agent-smith.svg \
	opencode-plugin/package.json $(wildcard opencode-plugin/src/*.ts opencode-plugin/src/lib/*.ts) \
	$(wildcard schemas/*.schema.json commands/*.md skills/*/SKILL.md)
EMBEDDED_SOURCES := agent-smith-blood/build-assets.ts agent-smith-blood/host-assets.ts agent-smith-blood/native-hooks.ts \
	agent-smith-blood/bundle-opencode.ts agent-smith-app/src/lib/storage-sql.ts scripts/lib/reporting-views.sql \
	agent-smith-app/src/lib/agent-hosts.ts $(wildcard $(DASHBOARD)/*.* $(DASHBOARD)/fonts/*) $(HOST_ASSETS) VERSION
NATIVE_ARCHIVE = agent-smith-$(shell cat VERSION)-$(shell uname -s)-$(shell uname -m).tar.gz
NPM_CONFIG_CACHE ?= /tmp/agent-smith-npm-cache
APP_CMD ?=
APP_ARGS ?=
TOOL_ARG := $(if $(TOOL),--tool $(TOOL),)
VERSION ?=

.PHONY: blood-build blood-package blood-package-test blood-test blood-bench help quick-help _help deps app-install opencode-install shell-test test release-test app-test opencode-test app-format app-lint format-check typecheck app-typecheck opencode-typecheck build app-build opencode-build app-compile app-pack-check actionlint lint lint-files pre-push install-git-hooks version sync-version set-version release app-cli app-doctor demo refresh-schemas validate-agent-config codex-install pi-install grok-install antigravity-install agent-analyze agent-validate-schemas agent-upgrade-settings agent-loop improve loop dashboard review

help:
	@$(MAKE) --no-print-directory _help HELP_MODE=full

quick-help:
	@$(MAKE) --no-print-directory _help HELP_MODE=quick

_help:
	@use_color=0; \
	if [ "$(CLICOLOR_FORCE)" = "1" ] || [ "$(FORCE_COLOR)" = "1" ] || \
	   { [ -z "$(NO_COLOR)" ] && [ -n "$(TERM)" ] && [ "$(TERM)" != "dumb" ]; }; then \
		use_color=1; \
	fi; \
	title_on=''; \
	title_off=''; \
	section_on=''; \
	row_on=''; \
	var_on=''; \
	note_on=''; \
	if [ "$$use_color" = "1" ]; then \
		title_on='\033[1m'; \
		title_off='\033[0m'; \
		section_on='\033[36m'; \
		row_on='\033[32m'; \
		var_on='\033[2m'; \
		note_on='\033[33m'; \
	fi; \
	print_title() { printf '%b%s%b\n' "$$title_on" "$$1" "$$title_off"; }; \
	print_section() { printf '\n%b%s%b\n' "$$section_on" "$$1" "$$title_off"; }; \
	print_row() { printf '  %b%-30s%b %s\n' "$$row_on" "$$1" "$$title_off" "$$2"; }; \
	print_var() { printf '  %b%s%b=%s %s\n' "$$var_on" "$$1" "$$title_off" "$$2" "$$3"; }; \
	if [ "$(HELP_MODE)" = "full" ] && [ "$(HELP_ASCII)" != "0" ] && [ -f "$(HELP_HEADER)" ]; then \
		if [ "$$use_color" = "1" ]; then \
			printf '\033[36m'; \
			cat "$(HELP_HEADER)"; \
			printf '\033[0m\n'; \
		else \
			cat "$(HELP_HEADER)"; \
			printf '\n'; \
		fi; \
	fi; \
	print_title "Agent Smith Make Targets"; \
	printf '\n'; \
	if [ "$(HELP_MODE)" = "quick" ]; then \
		print_section "Core Commands"; \
		print_row "make codex-install" "Install Agent Smith into Codex from this checkout"; \
		print_row "make pi-install" "Install Agent Smith into Pi from this checkout"; \
		print_row "make antigravity-install" "Register native Agent Smith hooks with Antigravity CLI"; \
		print_row "make grok-install" "Register Agent Smith plugin with Grok from this checkout"; \
		print_row "make build" "Build Blood and the host adapters"; \
		print_row "make deps" "Install Bun dependencies for the local packages"; \
		print_row "make app-doctor [APP_ARGS=--json]" "Run the Agent Smith CLI doctor from the repo root"; \
		print_row "make demo [APP_ARGS='--no-watch']" "Run the isolated full-loop demo"; \
		print_row "make refresh-schemas [TOOL=codex]" "Refresh all schema caches, or one with TOOL=claude|gemini|codex|opencode|pi|grok|antigravity"; \
		print_row "make validate-agent-config [TOOL=codex]" "Validate one installed agent config; set TOOL when auto-detect is ambiguous"; \
		print_row "make agent-validate-schemas TOOL=codex" "Run the validate-schemas skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make agent-upgrade-settings TOOL=codex" "Run the settings upgrade skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make agent-analyze TOOL=codex [SESSIONS=100]" "Run the analyze-config skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make dashboard" "Display activity, issues and fixes. Use APP_ARGS='--output report.html' for the interactive report"; \
		print_row "make improve TOOL=all" "Review the last $(SESSIONS) sessions per installed agent (alias: agent-loop)"; \
		print_row "make review [APP_ARGS='show 1']" "List deferred actions or inspect a review by ID"; \
		print_row "make loop TOOL=codex" "Apply and evaluate eligible changes. Use TOOL=all for all installed agents"; \
		printf '\n%b%s%b\n' "$$note_on" "Run \`make help\` for the full maintainer target list." "$$title_off"; \
	else \
		print_section "Help"; \
		print_row "make quick-help" "Show the compact quickstart surfaced by plain \`make\`"; \
		print_row "make help" "Show every maintained make target"; \
		print_section "Core Commands"; \
		print_row "make codex-install" "Install Agent Smith into Codex from this checkout"; \
		print_row "make pi-install" "Install Agent Smith into Pi from this checkout"; \
		print_row "make antigravity-install" "Register native Agent Smith hooks with Antigravity CLI"; \
		print_row "make grok-install" "Register Agent Smith plugin with Grok from this checkout"; \
		print_row "make build" "Build Blood and the host adapters"; \
		print_row "make deps" "Install Bun dependencies for the local packages"; \
		print_row "make demo [APP_ARGS='--no-watch']" "Run the isolated full-loop sandbox demo"; \
		print_row "make app-doctor [APP_ARGS=--json]" "Run the Agent Smith CLI doctor from the repo root"; \
		print_row "make refresh-schemas [TOOL=codex]" "Refresh all schema caches, or one with TOOL=claude|gemini|codex|opencode|pi|grok|antigravity"; \
		print_row "make validate-agent-config [TOOL=codex]" "Validate one installed agent config; set TOOL when auto-detect is ambiguous"; \
		print_row "make agent-validate-schemas TOOL=codex" "Run the validate-schemas skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make agent-upgrade-settings TOOL=codex" "Run the settings upgrade skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make agent-analyze TOOL=codex" "Run the analyze-config skill via Claude, Gemini, Codex, OpenCode, Pi, Grok, or Antigravity"; \
		print_row "make dashboard" "Display activity, issues and fixes. Use APP_ARGS='--output report.html' for the interactive report"; \
		print_row "make improve TOOL=all" "Review the last $(SESSIONS) sessions per installed agent (alias: agent-loop)"; \
		print_row "make review [APP_ARGS='show 1']" "List deferred actions or inspect a review by ID"; \
		print_row "make loop TOOL=codex" "Apply and evaluate eligible changes. Use TOOL=all for all installed agents"; \
		print_section "Validation"; \
		print_row "make shell-test" "Run the Bats suites for hooks, scripts, and metrics"; \
		print_row "make test" "Run the native, reference and integration tests"; \
		print_row "make blood-build" "Build the native Blood CLI"; \
		print_row "make blood-package" "Package the native CLI and write its checksum"; \
		print_row "make blood-package-test" "Verify the archive without a checkout or dev tools"; \
		print_row "make blood-test" "Compare Blood with TypeScript in isolated directories"; \
		print_row "make blood-bench" "Benchmark both SQLite rollup implementations"; \
		print_row "make app-test" "Run the standalone Agent Smith app test suite"; \
		print_row "make opencode-test" "Run the OpenCode plugin test suite"; \
		print_row "make lint" "Run the local lint suite used in CI"; \
		print_row "make actionlint" "Lint GitHub Actions workflows"; \
		print_row "make format-check" "Run formatter checks for the standalone app"; \
		print_row "make app-format" "Apply the standalone app formatter"; \
		print_row "make app-lint" "Run the standalone app linter"; \
		print_row "make typecheck" "Run TypeScript checks for the app and OpenCode plugin"; \
		print_row "make app-typecheck" "Run TypeScript checks for the standalone app"; \
		print_row "make opencode-typecheck" "Run TypeScript checks for the OpenCode plugin"; \
		print_row "make pre-push" "Run the full local validation gate before pushing"; \
		print_section "Build And Package"; \
		print_row "make app-cli APP_CMD=doctor [APP_ARGS=--json]" "Run the Agent Smith CLI from the repo root"; \
		print_row "make app-build" "Build the standalone Agent Smith Bun CLI bundle"; \
		print_row "make opencode-build" "Build the OpenCode plugin bundle"; \
		print_row "make app-compile" "Build a standalone executable for the current host"; \
		print_row "make app-pack-check" "Verify the npm package contents with a dry run"; \
		print_section "Version And Release"; \
		print_row "make version" "Print the current release version"; \
		print_row "make sync-version" "Sync package metadata to the checked-in VERSION"; \
		print_row "make set-version VERSION=1.0.1" "Update VERSION and sync release metadata"; \
		print_row "make release VERSION=1.0.1" "Run tests, then bump, tag, push, and create a GitHub release"; \
		print_section "Contributor Maintenance"; \
		print_row "make app-install" "Install Bun dependencies for the standalone app"; \
		print_row "make opencode-install" "Install Bun dependencies for the OpenCode plugin"; \
		print_row "make install-git-hooks" "Install the repo-managed pre-push hook dispatcher"; \
		print_section "Variables"; \
		print_var "TOOL" "$(if $(TOOL),$(TOOL),<auto>)" "(claude|gemini|codex|opencode|pi|grok|antigravity)"; \
		print_var "SESSIONS" "$(SESSIONS)" "(used by analyze and loop helpers)"; \
		print_var "HELP_ASCII" "$(HELP_ASCII)" "(set to 0 to hide the full help header image)"; \
		print_var "AGENT_CLI" "$(if $(AGENT_CLI),$(AGENT_CLI),<tool default>)" "(override the selected agent binary)"; \
		print_var "HELP_HEADER" "$(HELP_HEADER)" "(path to the ASCII header art)"; \
	fi

deps:
	@$(MAKE) app-install
	@$(MAKE) opencode-install

app-install:
	cd agent-smith-app && $(APP_BUN) install --frozen-lockfile

opencode-install:
	cd opencode-plugin && $(APP_BUN) install --frozen-lockfile

shell-test:
	$(BATS) --print-output-on-failure tests/lib/metrics.bats tests/hooks/security.bats tests/hooks/integration.bats tests/scripts/schema_tools.bats tests/scripts/run_agent_skill.bats tests/scripts/release.bats tests/scripts/codex_hook_layout.bats tests/scripts/gemini_hook_layout.bats tests/scripts/readme_compatibility.bats

test: blood-test
	@$(MAKE) shell-test AGENT_SMITH_RUNTIME=typescript
	@$(MAKE) app-test AGENT_SMITH_RUNTIME=typescript
	@$(MAKE) opencode-test AGENT_SMITH_RUNTIME=typescript

release-test:
	@$(MAKE) deps
	@$(MAKE) test

blood-build: $(NATIVE_CLI)

$(NATIVE_CLI): $(NATIVE_SOURCES) $(EMBEDDED_SOURCES) agent-smith-blood/assets.blood
	cd agent-smith-blood && $(BLOOD) pkg fetch && $(BLOOD) build -o agent-smith

agent-smith-blood/assets.blood: $(EMBEDDED_SOURCES)
	cd agent-smith-blood && $(APP_BUN) build-assets.ts

# Build before checkout commands where the compiler is installed. Hooks never compile.
ifneq ($(AGENT_SMITH_RUNTIME),typescript)
ifeq ($(AGENT_SMITH_BLOOD_BIN),)
ifneq ($(shell command -v "$(BLOOD)" 2>/dev/null),)
app-cli app-doctor demo codex-install pi-install grok-install antigravity-install dashboard review improve loop refresh-schemas validate-agent-config: blood-build
endif
endif
endif

blood-package: blood-build
	@set -e; \
	name="$(NATIVE_ARCHIVE)"; \
	mkdir -p agent-smith-blood/dist; \
	COPYFILE_DISABLE=1 tar -czf "agent-smith-blood/dist/$$name" LICENSE -C agent-smith-blood agent-smith; \
	cd agent-smith-blood/dist && shasum -a 256 "$$name" > "$$name.sha256"; \
	echo "Created agent-smith-blood/dist/$$name"

blood-package-test: blood-package
	bash scripts/test-native-package.sh "agent-smith-blood/dist/$(NATIVE_ARCHIVE)"

blood-test: blood-build
	cd agent-smith-blood && $(BLOOD) test && $(BLOOD) check && $(BLOOD) lint
	cd agent-smith-blood && $(APP_BUN) compare.ts && $(APP_BUN) dashboard-compare.ts
	cd agent-smith-blood && $(APP_BUN) hosts-parity.ts && $(APP_BUN) automation-parity.ts
	cd agent-smith-blood && $(APP_BUN) live-parity.ts && $(APP_BUN) standalone-parity.ts
	cd agent-smith-blood && $(APP_BUN) upgrade-parity.ts
	cd agent-smith-blood && $(APP_BUN) test native-hooks.test.ts
	AGENT_SMITH_RUNTIME=blood AGENT_SMITH_BLOOD_BIN="$(CURDIR)/$(NATIVE_CLI)" $(BATS) --print-output-on-failure tests/hooks tests/scripts/schema_tools.bats tests/scripts/codex_hook_layout.bats
	AGENT_SMITH_RUNTIME=auto AGENT_SMITH_BLOOD_BIN= $(BATS) --print-output-on-failure tests/scripts/runtime.bats
	cd opencode-plugin && AGENT_SMITH_RUNTIME=blood AGENT_SMITH_BLOOD_BIN="$(CURDIR)/$(NATIVE_CLI)" $(APP_BUN) test

blood-bench: blood-build
	cd agent-smith-blood && $(APP_BUN) compare.ts --bench

app-test:
	cd agent-smith-app && $(APP_BUN) test

opencode-test:
	cd opencode-plugin && $(APP_BUN) test

app-format:
	cd agent-smith-app && $(APP_BUN) run format
	cd agent-smith-app && node_modules/.bin/biome format --config-path=biome.json ../agent-smith-blood/*.ts

app-lint:
	cd agent-smith-app && $(APP_BUN) run lint
	cd agent-smith-app && node_modules/.bin/biome lint --config-path=biome.json --error-on-warnings ../agent-smith-blood/*.ts

app-build:
	cd agent-smith-app && $(APP_BUN) run build

opencode-build:
	cd opencode-plugin && $(APP_BUN) run build

build: blood-build
	@$(MAKE) app-build
	@$(MAKE) opencode-build

app-compile: blood-build
	@echo "Native CLI built at $(NATIVE_CLI)"

demo:
	$(APP_CLI) demo $(APP_ARGS)

app-pack-check:
	cd agent-smith-app && NPM_CONFIG_CACHE="$(NPM_CONFIG_CACHE)" $(APP_BUN) run pack:check

format-check:
	@$(MAKE) app-format

lint: lint-files actionlint

lint-files:
	find . -name '*.json' -not -path './.git/*' -print0 | xargs -0 -n1 jq empty
	for file in skills/*/SKILL.md; do \
		echo "Checking $$file"; \
		awk '\
			NR == 1 { if ($$0 != "---") exit 1 } \
			NR > 1 && $$0 == "---" { end=1; exit } \
			!end && /^name:[[:space:]]+/ { name=1 } \
			!end && /^description:[[:space:]]+/ { desc=1 } \
			END { exit !(name && desc && end) } \
		' "$$file" || { \
			echo "Invalid skill frontmatter in $$file" >&2; \
			exit 1; \
		}; \
	done
	$(SHELLCHECK) -x -P SCRIPTDIR agent-smith hooks/*.sh hooks/lib/*.sh scripts/*.sh scripts/lib/*.sh tests/setup_suite.bash
	$(SHFMT) -d agent-smith hooks/*.sh hooks/lib/*.sh scripts/*.sh scripts/lib/*.sh tests/setup_suite.bash
	$(MARKDOWNLINT) README.md agent-smith-blood/README.md commands/**/*.md skills/**/*.md

actionlint:
	$(ACTIONLINT)

typecheck:
	@$(MAKE) app-typecheck
	@$(MAKE) opencode-typecheck

app-typecheck:
	cd agent-smith-app && $(APP_BUN) run typecheck
	cd agent-smith-app && node_modules/.bin/tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --strict --skipLibCheck --types bun,node --resolveJsonModule ../agent-smith-blood/*.ts src/lib/dashboard/assets.d.ts

opencode-typecheck:
	cd opencode-plugin && $(APP_BUN) run typecheck

pre-push:
	@$(MAKE) deps
	@$(MAKE) lint
	@$(MAKE) format-check
	@$(MAKE) app-lint
	@$(MAKE) typecheck
	@$(MAKE) test
	@$(MAKE) build
	@$(MAKE) blood-package-test
	@$(MAKE) app-pack-check

install-git-hooks:
	"$(SHELL)" scripts/install-git-hooks.sh

version:
	@cat VERSION

sync-version:
	"$(SHELL)" scripts/set-version.sh --sync

set-version:
	@if [ -z "$(VERSION)" ]; then \
		echo "Usage: make set-version VERSION=1.0.1" >&2; \
		exit 1; \
	fi
	"$(SHELL)" scripts/set-version.sh "$(VERSION)"

release:
	@if [ -z "$(VERSION)" ]; then \
		echo "Usage: make release VERSION=1.0.1" >&2; \
		exit 1; \
	fi
	"$(SHELL)" scripts/release.sh "$(VERSION)"

refresh-schemas:
	"$(SHELL)" scripts/refresh-schemas.sh $(TOOL_ARG)

validate-agent-config:
	"$(SHELL)" scripts/validate-agent-config.sh $(TOOL_ARG) --refresh

codex-install:
	$(APP_CLI) install-codex

pi-install:
	$(APP_CLI) install-pi

antigravity-install:
	$(APP_CLI) install-antigravity

grok-install:
	$(APP_CLI) install-grok

app-cli:
	@if [ -z "$(strip $(APP_CMD))" ]; then \
		echo "Usage: make app-cli APP_CMD=doctor [APP_ARGS=--json]" >&2; \
		exit 1; \
	fi
	$(APP_CLI) $(APP_CMD) $(APP_ARGS)

app-doctor:
	$(APP_CLI) doctor $(APP_ARGS)

agent-analyze:
	AGENT_CLI="$(AGENT_CLI)" AGENT_SMITH_TOOL="$(TOOL)" SESSIONS="$(SESSIONS)" "$(SHELL)" scripts/run-agent-skill.sh analyze-config $(TOOL_ARG)

agent-validate-schemas:
	AGENT_CLI="$(AGENT_CLI)" AGENT_SMITH_TOOL="$(TOOL)" "$(SHELL)" scripts/run-agent-skill.sh validate-schemas $(TOOL_ARG)

agent-upgrade-settings:
	AGENT_CLI="$(AGENT_CLI)" AGENT_SMITH_TOOL="$(TOOL)" "$(SHELL)" scripts/run-agent-skill.sh upgrade-settings $(TOOL_ARG)

dashboard:
	@$(APP_CLI) dashboard $(TOOL_ARG) $(APP_ARGS)

review:
	@AGENT_CLI="$(AGENT_CLI)" $(APP_CLI) review $(TOOL_ARG) $(APP_ARGS)

improve loop:
	@AGENT_CLI="$(AGENT_CLI)" $(APP_CLI) $@ $(TOOL_ARG) --sessions "$(SESSIONS)" $(APP_ARGS)

agent-loop: improve
