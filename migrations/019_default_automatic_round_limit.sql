-- Migrations are replayed. Use the old column default to run the backfill
-- once so that a workspace can explicitly choose five rounds afterwards.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'api_review_settings'
      AND column_name = 'automatic_round_limit' AND column_default = '5'
  ) THEN
    -- Include workspaces that use the default without a settings row.
    UPDATE api_pull_request_workflow w
       SET wake_at = clock_timestamp(), next_run_at = clock_timestamp()
     WHERE (w.next_run_at IS NOT NULL OR
            (w.state ? 'limitNotice' AND NOT (w.state ? 'job')
             AND (w.state->>'automaticRounds')::integer < 20))
       AND NOT EXISTS (
         SELECT 1 FROM api_review_settings s
         WHERE s.organization_id = w.organization_id AND s.automatic_round_limit <> 5
       );

    UPDATE api_review_settings SET automatic_round_limit = 20 WHERE automatic_round_limit = 5;
    ALTER TABLE api_review_settings ALTER COLUMN automatic_round_limit SET DEFAULT 20;
  END IF;
END $$;
