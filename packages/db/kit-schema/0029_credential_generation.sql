-- Persist the per-User generation independently of Better Auth sessions and OAuth KV.
ALTER TABLE "user" ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 0
  CHECK (credential_generation BETWEEN 0 AND 9007199254740991);

CREATE TRIGGER kit_credential_generation_password_update
AFTER UPDATE OF password ON account
WHEN NEW.password IS NOT OLD.password
BEGIN
  UPDATE "user" SET credential_generation = credential_generation + 1 WHERE id = NEW.user_id;
END;

-- Better Auth resets a passwordless User by inserting their credential account.
CREATE TRIGGER kit_credential_generation_password_insert
AFTER INSERT ON account
WHEN NEW.password IS NOT NULL
BEGIN
  UPDATE "user" SET credential_generation = credential_generation + 1 WHERE id = NEW.user_id;
END;

CREATE TRIGGER kit_credential_generation_account_disable
AFTER UPDATE OF disabled ON "user"
WHEN OLD.disabled = 0 AND NEW.disabled = 1
BEGIN
  UPDATE "user" SET credential_generation = credential_generation + 1 WHERE id = NEW.id;
END;
