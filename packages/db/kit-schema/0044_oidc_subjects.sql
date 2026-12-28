-- OpenID subject bindings (ADR-0036): opt-in `oidc_subjects` set. One row per verified subject an
-- App assigned to one of its Users. The primary key gives a subject one User; the unique key gives
-- a User one subject per issuer. Better Auth neither reads nor deletes these rows. Subjects Google
-- issues are refused: native Google sign-in is their only path, so no subject has two owners.
CREATE TABLE oidc_subject (
  issuer TEXT NOT NULL
    CONSTRAINT oidc_subject_google_uses_native_sign_in CHECK (issuer <> 'https://accounts.google.com'),
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)),
  PRIMARY KEY (issuer, subject),
  UNIQUE (user_id, issuer)
);

-- An email match does not claim a bound User: while its email is unverified, it takes no new
-- provider link, whether or not the App still uses bindings. Credential rows are not concerned.
CREATE TRIGGER oidc_subject_account_link BEFORE INSERT ON account
WHEN NEW.provider_id <> 'credential' AND EXISTS (
  SELECT 1 FROM oidc_subject
  JOIN "user" ON "user".id = oidc_subject.user_id
  WHERE oidc_subject.user_id = NEW.user_id AND "user".email_verified = 0
)
BEGIN
  SELECT RAISE(ABORT, 'oidc_subject: bound User has an unverified email');
END;
