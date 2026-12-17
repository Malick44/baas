-- Bind a pending sign-in to the password it verified across dashboard replicas.
-- Older in-flight tickets lack a tag and must restart sign-in.
ALTER TABLE member_mfa_tickets
  ADD COLUMN credential_tag text,
  ADD COLUMN pending_password_hash text;
