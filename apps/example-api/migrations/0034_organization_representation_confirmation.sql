-- One server-issued, short-lived confirmation per App and personal session.
CREATE TABLE organization_representation_confirmations (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL,
  subject_user_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (app_id, session_id)
);
