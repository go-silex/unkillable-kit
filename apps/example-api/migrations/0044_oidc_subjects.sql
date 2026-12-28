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
