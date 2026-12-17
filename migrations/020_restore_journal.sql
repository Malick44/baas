-- A row is a durable hold. Never expire it based on age or infer commit from a timeout.
CREATE TABLE restore_journal (
  ref text PRIMARY KEY REFERENCES projects(ref),
  cluster_id text NOT NULL REFERENCES clusters(id),
  operation text NOT NULL CHECK (operation IN ('backup.restore', 'pitr.restore')),
  phase text NOT NULL CHECK (phase IN ('staging', 'publishing', 'cleanup')),
  previous_oid oid,
  staged_oid oid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
