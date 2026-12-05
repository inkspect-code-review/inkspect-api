-- A snapshot is replaced only after every page of the PR has been read.
ALTER TABLE api_pull_request_workflow
  ADD COLUMN IF NOT EXISTS thread_sync_due timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS resolved_threads jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS continued_threads jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS api_thread_sync_due ON api_pull_request_workflow(thread_sync_due);

-- A later review may link to the original comment instead of posting its own.
CREATE OR REPLACE FUNCTION api_continued_threads(s jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(jsonb_object_agg((s->>'job') || ':' || key, value->>'continued'), '{}')
  FROM jsonb_each(coalesce(s->'findings','{}')) WHERE value ? 'continued' AND s->>'job' IS NOT NULL
$$;
CREATE OR REPLACE FUNCTION api_remember_finding_threads() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state->'findings' IS DISTINCT FROM OLD.state->'findings' OR NEW.state->'job' IS DISTINCT FROM OLD.state->'job' THEN
    NEW.continued_threads := NEW.continued_threads || api_continued_threads(NEW.state);
  END IF;
  IF NEW.state->'published' IS DISTINCT FROM OLD.state->'published' THEN
    NEW.thread_sync_due := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER api_remember_finding_threads BEFORE UPDATE OF state ON api_pull_request_workflow
  FOR EACH ROW EXECUTE FUNCTION api_remember_finding_threads();
UPDATE api_pull_request_workflow SET continued_threads=continued_threads || api_continued_threads(state)
  WHERE NOT continued_threads @> api_continued_threads(state);
