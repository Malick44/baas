-- Keep an immutable digest per archive name, even after the corresponding bytes expire.
-- Concurrent uploads can retry the same content, but cannot publish different content.
CREATE TABLE wal_claims (
  cluster_id text NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
  filename text NOT NULL,
  digest bytea NOT NULL,
  PRIMARY KEY (cluster_id, filename)
);
