-- Only shared physical archives have a compressed-file digest.
ALTER TABLE pitr_base_backups ADD COLUMN archive_sha256 bytea
  CHECK (archive_sha256 IS NULL OR octet_length(archive_sha256) = 32);
-- Keep the prior placement visible until cleanup is acknowledged.
ALTER TABLE projects ADD COLUMN move_cleanup text REFERENCES clusters(id);
