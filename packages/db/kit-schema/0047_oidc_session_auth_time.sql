-- Authentication time of tracked OpenID sessions (ADR-0037): opt-in `oidc_session_auth_time` set,
-- applied after `oidc_sessions`. `auth_time` of the sign-in ID token, in seconds on the issuer's
-- clock like `issued_at`; null for a session recorded without it. An authentication never follows
-- the token that reports it, so a value in milliseconds is refused.
ALTER TABLE oidc_session ADD COLUMN auth_time INTEGER
  CHECK (auth_time > 0 AND auth_time <= issued_at);
