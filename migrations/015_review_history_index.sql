-- Use the same millisecond precision as the timestamp in the history cursor.
CREATE INDEX IF NOT EXISTS api_engine_job_review_history ON api_engine_job
  (organization_id,repository_id,connection_id,installation_id,date_trunc('milliseconds',created_at AT TIME ZONE 'UTC') DESC,id DESC)
  WHERE NOT (request ? 'fix_of');
