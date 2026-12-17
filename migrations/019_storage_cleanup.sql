-- Candidates are recorded before external writes or committed metadata deletion.
-- The cleanup worker rechecks ownership in the project database before removing bytes.
CREATE TABLE storage_cleanup (
  ref text NOT NULL REFERENCES projects(ref) ON DELETE CASCADE,
  object_id uuid NOT NULL,
  retry_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  PRIMARY KEY (ref, object_id)
);
CREATE INDEX storage_cleanup_due ON storage_cleanup (retry_at);
