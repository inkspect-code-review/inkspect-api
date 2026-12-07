ALTER TABLE api_review_settings
  ADD COLUMN IF NOT EXISTS automatic_round_limit integer NOT NULL DEFAULT 5
  CHECK (automatic_round_limit >= 0);
