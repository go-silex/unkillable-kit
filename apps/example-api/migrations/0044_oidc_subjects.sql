-- OpenID subject bindings (ADR-0036): opt-in `oidc_subjects` set. One row per verified subject an
-- App assigned to one of its Users. The primary key gives a subject one User; the unique key gives
-- a User one subject per issuer. Better Auth neither reads nor deletes these rows.
CREATE TABLE oidc_subject (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)),
  PRIMARY KEY (issuer, subject),
  UNIQUE (user_id, issuer)
);

-- New provider links respect bindings, whether or not the App still uses them. A bound subject
-- links only to its User, and a bound User whose email is unverified links only a bound subject:
-- an email match does not claim that User. Credential rows and existing links are not concerned.
-- `bindOidcSubject` checks the opposite order in its own statement.
CREATE TRIGGER oidc_subject_account_link BEFORE INSERT ON account
WHEN NEW.provider_id <> 'credential'
  AND NOT EXISTS (
    SELECT 1 FROM oidc_subject
    WHERE issuer = NEW.issuer AND subject = NEW.account_id AND user_id = NEW.user_id
  )
  AND (
    EXISTS (SELECT 1 FROM oidc_subject WHERE issuer = NEW.issuer AND subject = NEW.account_id)
    OR EXISTS (
      SELECT 1 FROM oidc_subject
      JOIN "user" ON "user".id = oidc_subject.user_id
      WHERE oidc_subject.user_id = NEW.user_id AND "user".email_verified = 0
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'oidc_subject: link conflicts with a binding');
END;
