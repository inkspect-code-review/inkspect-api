ALTER TABLE api_review_settings
  ADD COLUMN IF NOT EXISTS review_language text NOT NULL DEFAULT 'english'
  CHECK (review_language IN ('english', 'pull_request'));
