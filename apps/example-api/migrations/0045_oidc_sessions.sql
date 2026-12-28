-- Sessions opened from an OpenID sign-in (ADR-0037): opt-in `oidc_sessions` set. One row per App
-- session, naming the issuer session (`sid`) behind it and when the issuer last confirmed it. The
-- row goes with its session, however that session ends.
CREATE TABLE oidc_session (
  session_id TEXT PRIMARY KEY NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  sid TEXT NOT NULL,
  -- `iat` of the sign-in ID token, in seconds on the issuer's clock.
  issued_at INTEGER NOT NULL,
  -- Last successful validation, in milliseconds on the App's clock.
  validated_at INTEGER NOT NULL
);

CREATE INDEX idx_oidc_session_sid ON oidc_session (issuer, sid);
CREATE INDEX idx_oidc_session_subject ON oidc_session (issuer, subject);
