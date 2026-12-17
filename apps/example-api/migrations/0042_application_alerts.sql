-- Opt-in scheduled application incident alerts (@kit/production-alerts/application).
-- One state row per evaluator (single writer, compare-and-set on `version`) and one delivery
-- receipt per Slack message. Rows hold validated tokens, counts, UTC times and rendered text built
-- from server configuration; never raw telemetry text.
CREATE TABLE application_alert_state (
  evaluator TEXT NOT NULL CHECK (typeof(evaluator) = 'text' AND length(evaluator) BETWEEN 1 AND 48 AND evaluator NOT GLOB '*[^a-z0-9-]*'),
  version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version >= 0),
  writer TEXT NOT NULL CHECK (typeof(writer) = 'text' AND length(writer) BETWEEN 1 AND 64),
  now_ms INTEGER NOT NULL CHECK (typeof(now_ms) = 'integer' AND now_ms BETWEEN 0 AND 9007199254740991),
  evaluated_until INTEGER NOT NULL CHECK (typeof(evaluated_until) = 'integer' AND evaluated_until BETWEEN 0 AND 9007199254740991),
  book_json TEXT NOT NULL CHECK (json_valid(book_json) AND length(book_json) <= 1500000),
  scopes_json TEXT NOT NULL CHECK (json_valid(scopes_json) AND length(scopes_json) <= 65536),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (evaluator)
);

CREATE TABLE application_alert_deliveries (
  evaluator TEXT NOT NULL CHECK (typeof(evaluator) = 'text' AND length(evaluator) BETWEEN 1 AND 48),
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND length(id) BETWEEN 1 AND 512),
  kind TEXT NOT NULL CHECK (kind IN ('incidents', 'regression', 'monitoring-degraded', 'monitoring-restored')),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND length(org_id) BETWEEN 1 AND 64),
  service TEXT NOT NULL CHECK (typeof(service) = 'text' AND length(service) BETWEEN 1 AND 63),
  environment TEXT NOT NULL CHECK (typeof(environment) = 'text' AND length(environment) BETWEEN 1 AND 63),
  transition_ids TEXT NOT NULL CHECK (json_valid(transition_ids) AND json_type(transition_ids) = 'array' AND length(transition_ids) <= 32768),
  text TEXT NOT NULL CHECK (typeof(text) = 'text' AND length(text) BETWEEN 1 AND 4000),
  status TEXT NOT NULL CHECK (status IN ('sending', 'confirmed', 'refused', 'ambiguous')),
  writer TEXT NOT NULL CHECK (typeof(writer) = 'text' AND length(writer) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (evaluator, id)
);

CREATE INDEX idx_application_alert_deliveries_created ON application_alert_deliveries (evaluator, created_at);
CREATE INDEX idx_application_alert_deliveries_status ON application_alert_deliveries (evaluator, status, created_at);
CREATE INDEX idx_application_alert_deliveries_org ON application_alert_deliveries (org_id, evaluator, created_at);
