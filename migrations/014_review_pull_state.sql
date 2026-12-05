CREATE TABLE IF NOT EXISTS api_review_pull_state (
  organization_id text NOT NULL, repository_id text NOT NULL, connection_id text NOT NULL,
  installation_id bigint NOT NULL, number integer NOT NULL,
  state text CHECK (state IN ('open','draft','closed','merged')),
  observed_at timestamptz, checked_at timestamptz, next_check_at timestamptz DEFAULT now(),
  PRIMARY KEY (organization_id,repository_id,connection_id,installation_id,number)
);
CREATE INDEX IF NOT EXISTS api_review_pull_state_due ON api_review_pull_state(next_check_at) WHERE next_check_at IS NOT NULL;
