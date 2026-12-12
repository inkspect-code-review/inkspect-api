-- Existing installations name this inline constraint automatically.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='api_pull_request_message'::regclass
      AND conname='api_pull_request_message_intent_v2') THEN
    ALTER TABLE api_pull_request_message
      DROP CONSTRAINT IF EXISTS api_pull_request_message_intent_check,
      ADD CONSTRAINT api_pull_request_message_intent_v2 CHECK (intent IN ('review','explain','apply'));
  END IF;
END $$;
