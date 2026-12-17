-- The migrator seals existing values with the application vault in this same transaction.
ALTER TABLE project_settings ADD COLUMN function_env_enc jsonb NOT NULL DEFAULT '{}';
ALTER TABLE project_settings ADD CONSTRAINT no_plaintext_function_env
  CHECK (NOT (settings ? 'function_env')) NOT VALID;
