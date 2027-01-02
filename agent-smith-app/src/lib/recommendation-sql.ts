// Locale-specific ordering can give the same Unicode paths a different
// fingerprint. Never auto-retry an ambiguous blocked or stalled action.
export const blockedAlias = `EXISTS (
    SELECT 1 FROM recommendation_history old
    WHERE h.action_count>1 AND length(CAST(h.target_files_json AS blob))<>length(h.target_files_json)
      AND old.repo_root=h.repo_root AND old.tool=h.tool AND old.fingerprint<>h.fingerprint
      AND old.last_state IN ('blocked','stalled') AND old.action_count=h.action_count
      AND old.category=h.category AND lower(trim(old.recommendation_id))=lower(trim(h.recommendation_id))
      AND old.target_files_json=h.target_files_json
  )`;

// Both runtimes write the same history. Only a later run can reopen resolved work.
export const recommendationSql = {
  mark_recommendation: `
    INSERT INTO recommendation_history(repo_root,tool,fingerprint,recommendation_id,title,priority,category,
      target_files_json,action_count,first_seen_at,last_seen_at,last_seen_run_id)
    VALUES(?,?,?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'),?)
    ON CONFLICT(repo_root,tool,fingerprint) DO UPDATE SET
      recommendation_id=excluded.recommendation_id, title=excluded.title, priority=excluded.priority,
      category=excluded.category, target_files_json=excluded.target_files_json, action_count=excluded.action_count,
      last_seen_at=excluded.last_seen_at, last_seen_run_id=excluded.last_seen_run_id,
      regression_count=regression_count+(last_state='resolved' AND last_seen_run_id IS NOT excluded.last_seen_run_id),
      last_state=CASE WHEN last_state='resolved' AND last_seen_run_id IS NOT excluded.last_seen_run_id THEN 'regressed' ELSE last_state END
  `,
  eligible_recommendation: `
    SELECT total_attempts FROM recommendation_history h WHERE repo_root=? AND tool=? AND fingerprint=?
    AND last_state NOT IN ('resolved','blocked','stalled') AND (last_state='regressed' OR total_attempts<2)
    AND NOT ${blockedAlias}
  `,
  record_attempt: `
    INSERT INTO recommendation_attempts(repo_root,tool,fingerprint,run_id,iteration_index,recorded_at,state,
        recommendation_id,title,apply_summary,evaluation_summary,changed_files_json)
    VALUES(?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),?,?,?,?,NULLIF(?,''),?)
  `,
  update_outcome: `
    UPDATE recommendation_history SET total_attempts=total_attempts+1,last_state=?1,last_summary=?2,
      resolved_count=resolved_count+(?1='resolved'), blocked_count=blocked_count+(?1='blocked'),
      stalled_count=stalled_count+(?1='stalled'), last_attempted_at=last_seen_at,
      last_resolved_at=CASE WHEN ?1='resolved' THEN last_seen_at ELSE last_resolved_at END
    WHERE repo_root=?3 AND tool=?4 AND fingerprint=?5
  `,
} as const;
