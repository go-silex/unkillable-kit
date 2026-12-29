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
