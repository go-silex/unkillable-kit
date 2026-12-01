-- Slack installations, User links, email hints and OAuth transactions (ADR-0021).
-- Tables composed by `@kit/slack/schema`; no email, OIDC token or plaintext credential column.
CREATE TABLE slack_installations (
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND length(id) BETWEEN 1 AND 256 AND substr(id,1,1) GLOB '[A-Za-z0-9]' AND id NOT GLOB '*[^A-Za-z0-9._-]*'),
  org_id TEXT NOT NULL UNIQUE CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  team_id TEXT NOT NULL UNIQUE CHECK (typeof(team_id) = 'text' AND length(team_id) BETWEEN 1 AND 64 AND team_id NOT GLOB '*[^A-Z0-9]*'),
  team_name TEXT NOT NULL CHECK (typeof(team_name) = 'text' AND instr(team_name, char(0)) = 0 AND length(team_name) BETWEEN 1 AND 256),
  app_id TEXT NOT NULL CHECK (typeof(app_id) = 'text' AND length(app_id) BETWEEN 1 AND 64 AND app_id NOT GLOB '*[^A-Z0-9]*'),
  bot_user_id TEXT NOT NULL CHECK (typeof(bot_user_id) = 'text' AND length(bot_user_id) BETWEEN 1 AND 64 AND bot_user_id NOT GLOB '*[^A-Z0-9]*'),
  granted_scopes_json TEXT NOT NULL CHECK (json_valid(granted_scopes_json) AND json_type(granted_scopes_json) = 'array'),
  status TEXT NOT NULL CHECK (status IN ('active','revoked','disconnecting')),
  status_reason TEXT CHECK (status_reason IS NULL OR status_reason IN ('auth_indeterminate','revocation_requested','token_revoked','account_inactive','token_expired')),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991),
  token_ciphertext_json TEXT CHECK (token_ciphertext_json IS NULL OR (json_valid(token_ciphertext_json) AND length(token_ciphertext_json) BETWEEN 1 AND 4096)),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  CHECK (status <> 'active' OR (token_ciphertext_json IS NOT NULL AND status_reason IS NULL)),
  CHECK (status <> 'disconnecting' OR (token_ciphertext_json IS NOT NULL AND status_reason IN ('auth_indeterminate','revocation_requested'))),
  CHECK (status <> 'revoked' OR (token_ciphertext_json IS NULL AND status_reason IN ('token_revoked','account_inactive','token_expired'))),
  PRIMARY KEY (id),
  UNIQUE (id, org_id)
);
CREATE TABLE slack_user_links (
  installation_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL CHECK (typeof(user_id) = 'text' AND instr(user_id, char(0)) = 0 AND length(user_id) BETWEEN 1 AND 256),
  team_id TEXT NOT NULL CHECK (typeof(team_id) = 'text' AND length(team_id) BETWEEN 1 AND 64 AND team_id NOT GLOB '*[^A-Z0-9]*'),
  issuer TEXT NOT NULL CHECK (issuer = 'https://slack.com'),
  subject TEXT NOT NULL CHECK (typeof(subject) = 'text' AND length(subject) BETWEEN 1 AND 255 AND subject NOT GLOB '*[^!-~]*'),
  slack_user_id TEXT NOT NULL CHECK (slack_user_id = subject),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (installation_id, org_id, user_id),
  FOREIGN KEY (installation_id, org_id) REFERENCES slack_installations(id, org_id) ON DELETE CASCADE
);
CREATE TABLE slack_email_matches (
  installation_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL CHECK (typeof(user_id) = 'text' AND instr(user_id, char(0)) = 0 AND length(user_id) BETWEEN 1 AND 256),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991),
  email_fingerprint TEXT NOT NULL CHECK (length(email_fingerprint) = 64 AND email_fingerprint NOT GLOB '*[^0-9a-f]*'),
  slack_user_id TEXT NOT NULL CHECK (typeof(slack_user_id) = 'text' AND length(slack_user_id) BETWEEN 1 AND 64 AND slack_user_id NOT GLOB '*[^A-Z0-9]*'),
  resolved_at INTEGER NOT NULL CHECK (typeof(resolved_at) = 'integer' AND resolved_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (installation_id, org_id, user_id),
  FOREIGN KEY (installation_id, org_id) REFERENCES slack_installations(id, org_id) ON DELETE CASCADE
);
CREATE TABLE slack_oauth_transactions (
  state_hash TEXT NOT NULL CHECK (length(state_hash) = 64 AND state_hash NOT GLOB '*[^0-9a-f]*'),
  purpose TEXT NOT NULL CHECK (purpose IN ('installation','user_link')),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  user_id TEXT NOT NULL CHECK (typeof(user_id) = 'text' AND instr(user_id, char(0)) = 0 AND length(user_id) BETWEEN 1 AND 256),
  session_binding_hash TEXT NOT NULL CHECK (length(session_binding_hash) = 64 AND session_binding_hash NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at = created_at + 600000),
  nonce_hash TEXT CHECK (nonce_hash IS NULL OR (length(nonce_hash) = 64 AND nonce_hash NOT GLOB '*[^0-9a-f]*')),
  installation_id TEXT,
  generation INTEGER CHECK (generation IS NULL OR (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991)),
  expected_team_id TEXT CHECK (expected_team_id IS NULL OR (typeof(expected_team_id) = 'text' AND length(expected_team_id) BETWEEN 1 AND 64 AND expected_team_id NOT GLOB '*[^A-Z0-9]*')),
  consumed_at INTEGER CHECK (consumed_at IS NULL OR (typeof(consumed_at) = 'integer' AND consumed_at BETWEEN 0 AND 9007199254740991)),
  CHECK ((installation_id IS NULL) = (generation IS NULL) AND (installation_id IS NULL) = (expected_team_id IS NULL)),
  CHECK (purpose <> 'user_link' OR (nonce_hash IS NOT NULL AND installation_id IS NOT NULL)),
  CHECK (purpose <> 'installation' OR nonce_hash IS NULL),
  PRIMARY KEY (state_hash),
  FOREIGN KEY (installation_id, org_id) REFERENCES slack_installations(id, org_id) ON DELETE CASCADE
);
CREATE INDEX slack_oauth_transactions_org_expires ON slack_oauth_transactions (org_id, expires_at);
CREATE INDEX slack_oauth_transactions_installation ON slack_oauth_transactions (installation_id, org_id);
