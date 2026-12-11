-- Organization representation is opt-in and read-only; terminal rows remain attached until return.
CREATE TABLE organization_representation_apps (
  id TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  inactivity_ms INTEGER NOT NULL DEFAULT 3600000 CHECK (typeof(inactivity_ms) = 'integer' AND inactivity_ms BETWEEN 1 AND 9007199254740991)
);

CREATE TABLE organization_representation_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES session(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  subject_user_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  actor_member_id TEXT NOT NULL,
  subject_member_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  inactivity_ms INTEGER NOT NULL CHECK (typeof(inactivity_ms) = 'integer' AND inactivity_ms BETWEEN 1 AND 9007199254740991),
  ended_reason TEXT CHECK (ended_reason IN ('revoked', 'expired')),
  CHECK (actor_user_id <> subject_user_id)
);

CREATE INDEX organization_representation_sessions_app_idx ON organization_representation_sessions(app_id) WHERE ended_reason IS NULL;
CREATE INDEX organization_representation_sessions_org_idx ON organization_representation_sessions(organization_id) WHERE ended_reason IS NULL;
CREATE INDEX organization_representation_sessions_actor_idx ON organization_representation_sessions(actor_user_id) WHERE ended_reason IS NULL;
CREATE INDEX organization_representation_sessions_subject_idx ON organization_representation_sessions(subject_user_id) WHERE ended_reason IS NULL;
CREATE INDEX organization_representation_sessions_actor_member_idx ON organization_representation_sessions(actor_member_id) WHERE ended_reason IS NULL;
CREATE INDEX organization_representation_sessions_subject_member_idx ON organization_representation_sessions(subject_member_id) WHERE ended_reason IS NULL;

-- The journal deliberately has no foreign keys: it outlives sessions and memberships.
CREATE TABLE organization_representation_journal (
  delegation_id TEXT PRIMARY KEY NOT NULL,
  subject_user_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  started_at INTEGER NOT NULL
);
CREATE INDEX organization_representation_journal_subject_idx ON organization_representation_journal(subject_user_id);

CREATE TRIGGER organization_representation_member_delete AFTER DELETE ON member
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND (actor_member_id = OLD.id OR subject_member_id = OLD.id);
END;

CREATE TRIGGER organization_representation_member_update AFTER UPDATE OF id, organization_id, user_id, role ON member
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND (
    (actor_member_id = OLD.id AND (NEW.id IS NOT OLD.id OR NEW.organization_id IS NOT OLD.organization_id OR NEW.user_id IS NOT OLD.user_id OR NEW.role COLLATE BINARY NOT IN ('owner', 'admin')))
    OR (subject_member_id = OLD.id AND (NEW.id IS NOT OLD.id OR NEW.organization_id IS NOT OLD.organization_id OR NEW.user_id IS NOT OLD.user_id OR NEW.role COLLATE BINARY IN ('owner', 'admin')))
  );
END;

-- REPLACE deletes need not fire DELETE triggers; inspect the inserted binding.
CREATE TRIGGER organization_representation_member_insert AFTER INSERT ON member
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND (
    (actor_member_id = NEW.id AND (organization_id IS NOT NEW.organization_id OR actor_user_id IS NOT NEW.user_id OR NEW.role COLLATE BINARY NOT IN ('owner', 'admin')))
    OR (subject_member_id = NEW.id AND (organization_id IS NOT NEW.organization_id OR subject_user_id IS NOT NEW.user_id OR NEW.role COLLATE BINARY IN ('owner', 'admin')))
    OR (organization_id = NEW.organization_id AND actor_user_id = NEW.user_id AND actor_member_id IS NOT NEW.id)
    OR (organization_id = NEW.organization_id AND subject_user_id = NEW.user_id AND subject_member_id IS NOT NEW.id)
  );
END;

CREATE TRIGGER organization_representation_user_update AFTER UPDATE OF disabled, credential_generation, id ON user
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND (
    (actor_user_id = OLD.id AND (NEW.disabled <> 0 OR NEW.credential_generation IS NOT OLD.credential_generation OR NEW.id IS NOT OLD.id))
    OR (subject_user_id = OLD.id AND (NEW.disabled <> 0 OR NEW.id IS NOT OLD.id))
  );
END;

CREATE TRIGGER organization_representation_user_delete BEFORE DELETE ON user
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND (actor_user_id = OLD.id OR subject_user_id = OLD.id);
END;

CREATE TRIGGER organization_representation_platform_role_insert AFTER INSERT ON user_platform_roles
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND subject_user_id = NEW.user_id;
END;

CREATE TRIGGER organization_representation_platform_role_update AFTER UPDATE ON user_platform_roles
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND subject_user_id = NEW.user_id;
END;

CREATE TRIGGER organization_representation_org_update AFTER UPDATE OF id, status ON organization
WHEN NEW.id IS NOT OLD.id OR NEW.status COLLATE BINARY <> 'active'
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND organization_id = OLD.id;
END;
CREATE TRIGGER organization_representation_org_delete BEFORE DELETE ON organization
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND organization_id = OLD.id;
END;

CREATE TRIGGER organization_representation_app_update AFTER UPDATE OF id, enabled ON organization_representation_apps
WHEN NEW.id IS NOT OLD.id OR NEW.enabled <> 1
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND app_id = OLD.id;
END;
CREATE TRIGGER organization_representation_app_delete AFTER DELETE ON organization_representation_apps
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND app_id = OLD.id;
END;
CREATE TRIGGER organization_representation_app_insert AFTER INSERT ON organization_representation_apps
WHEN NEW.enabled <> 1
BEGIN
  UPDATE organization_representation_sessions SET ended_reason = 'revoked'
  WHERE ended_reason IS NULL AND app_id = NEW.id;
END;

-- A late session extension must not revive an already expired personal session.
CREATE TRIGGER organization_representation_session_update BEFORE UPDATE OF user_id, credential_generation, expires_at ON session
WHEN OLD.expires_at <= CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
  OR NEW.user_id IS NOT OLD.user_id OR NEW.credential_generation IS NOT OLD.credential_generation
  OR NEW.expires_at <= CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)
BEGIN
  UPDATE organization_representation_sessions
  SET ended_reason = CASE WHEN OLD.expires_at <= CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) THEN 'expired' ELSE 'revoked' END
  WHERE ended_reason IS NULL AND session_id = OLD.id;
END;

CREATE TRIGGER organization_representation_impersonation_slot BEFORE INSERT ON impersonation_sessions
WHEN EXISTS (SELECT 1 FROM organization_representation_sessions WHERE session_id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'actor session already has organization representation');
END;
