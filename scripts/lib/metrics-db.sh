#!/bin/bash

agent_smith_metrics_migrate_sessions_schema() {
	local db_file="$1"

	for col_def in \
		"cwd TEXT" \
		"input_tokens INTEGER DEFAULT 0" \
		"output_tokens INTEGER DEFAULT 0" \
		"cache_read_tokens INTEGER DEFAULT 0" \
		"cache_create_tokens INTEGER DEFAULT 0" \
		"estimated_cost_usd REAL DEFAULT 0.0" \
		"model TEXT" \
		"assistant_turns INTEGER DEFAULT 0" \
		"compression_count INTEGER DEFAULT 0" \
		"auto_denial_count INTEGER DEFAULT 0" \
		"ended_at TEXT" \
		"end_reason TEXT"; do
		sqlite3 "$db_file" "ALTER TABLE sessions ADD COLUMN $col_def;" 2>/dev/null || true
	done
}

agent_smith_metrics_apply_reporting_views() {
	local db_file="$1"

	agent_smith_metrics_migrate_sessions_schema "$db_file"

	sqlite3 -bail "$db_file" <"${BASH_SOURCE[0]%/*}/reporting-views.sql"
}
