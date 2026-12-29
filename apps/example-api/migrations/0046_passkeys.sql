-- Passkeys of existing Users (ADR-0038): opt-in `passkeys` set. One row per WebAuthn credential,
-- written by `@better-auth/passkey`. The unique credential id gives a credential a single owner,
-- whatever the writer, and the row goes with its User.
CREATE TABLE passkey (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT,
  public_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL,
  counter INTEGER NOT NULL,
  device_type TEXT NOT NULL,
  backed_up INTEGER NOT NULL,
  transports TEXT,
  created_at INTEGER,
  aaguid TEXT
);

CREATE UNIQUE INDEX uq_passkey_credential_id ON passkey (credential_id);
CREATE INDEX idx_passkey_user_id ON passkey (user_id);

-- Enrollment reads the account before it verifies the credential. The write checks it again, so a
-- User disabled in between, or whose email is still unproved, gets no credential.
CREATE TRIGGER kit_passkey_eligible_holder
BEFORE INSERT ON passkey
WHEN NOT EXISTS (
  SELECT 1 FROM "user" WHERE id = NEW.user_id AND disabled = 0 AND email_verified = 1
)
BEGIN
  SELECT RAISE(ABORT, 'passkey: holder is not active with a verified email');
END;
