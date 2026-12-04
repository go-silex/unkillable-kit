ALTER TABLE "session" ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT -1
  CHECK (credential_generation BETWEEN -1 AND 9007199254740991);
