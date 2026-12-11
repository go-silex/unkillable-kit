-- Multi-tenant OTLP/HTTP JSON ingestion, write-only ingest keys and D1 storage (ADR-0030).
-- Tables composed by `@kit/otel/schema`; plaintext ingest keys are never stored.
CREATE TABLE otel_org_settings (
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  capture_content INTEGER NOT NULL DEFAULT 0 CHECK (capture_content IN (0, 1)),
  retention_days INTEGER NOT NULL DEFAULT 90 CHECK (typeof(retention_days) = 'integer' AND retention_days BETWEEN 1 AND 3650),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (org_id)
);

CREATE TABLE otel_ingest_keys (
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND instr(id, char(0)) = 0 AND length(id) BETWEEN 1 AND 256 AND substr(id, 1, 1) GLOB '[A-Za-z0-9]' AND id NOT GLOB '*[^A-Za-z0-9._-]*'),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  name TEXT NOT NULL CHECK (typeof(name) = 'text' AND instr(name, char(0)) = 0 AND length(name) BETWEEN 1 AND 128),
  key_prefix TEXT NOT NULL CHECK (typeof(key_prefix) = 'text' AND length(key_prefix) = 12 AND substr(key_prefix, 1, 5) = 'otlp_' AND substr(key_prefix, 6) NOT GLOB '*[^0-9a-f]*'),
  key_hash TEXT NOT NULL UNIQUE CHECK (typeof(key_hash) = 'text' AND length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  created_by_user_id TEXT CHECK (created_by_user_id IS NULL OR (typeof(created_by_user_id) = 'text' AND instr(created_by_user_id, char(0)) = 0 AND length(created_by_user_id) BETWEEN 1 AND 256)),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 9007199254740991),
  last_used_at INTEGER CHECK (last_used_at IS NULL OR (typeof(last_used_at) = 'integer' AND last_used_at BETWEEN 0 AND 9007199254740991)),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR (typeof(revoked_at) = 'integer' AND revoked_at BETWEEN 0 AND 9007199254740991)),
  PRIMARY KEY (id),
  UNIQUE (id, org_id)
);

CREATE INDEX idx_otel_ingest_keys_org_created ON otel_ingest_keys (org_id, created_at DESC);
CREATE INDEX idx_otel_ingest_keys_prefix ON otel_ingest_keys (key_prefix);

CREATE TABLE otel_events (
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND instr(id, char(0)) = 0 AND length(id) BETWEEN 1 AND 256 AND substr(id, 1, 1) GLOB '[A-Za-z0-9]' AND id NOT GLOB '*[^A-Za-z0-9._-]*'),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  observed_at INTEGER NOT NULL CHECK (typeof(observed_at) = 'integer' AND observed_at BETWEEN 0 AND 9007199254740991),
  received_at INTEGER NOT NULL CHECK (typeof(received_at) = 'integer' AND received_at BETWEEN 0 AND 9007199254740991),
  service_name TEXT CHECK (service_name IS NULL OR (typeof(service_name) = 'text' AND length(service_name) BETWEEN 1 AND 256)),
  service_version TEXT CHECK (service_version IS NULL OR (typeof(service_version) = 'text' AND length(service_version) BETWEEN 1 AND 128)),
  event_name TEXT NOT NULL CHECK (typeof(event_name) = 'text' AND instr(event_name, char(0)) = 0 AND length(event_name) BETWEEN 1 AND 256),
  severity_text TEXT CHECK (severity_text IS NULL OR (typeof(severity_text) = 'text' AND length(severity_text) BETWEEN 1 AND 64)),
  user_email TEXT CHECK (user_email IS NULL OR (typeof(user_email) = 'text' AND length(user_email) BETWEEN 1 AND 320)),
  user_id TEXT CHECK (user_id IS NULL OR (typeof(user_id) = 'text' AND length(user_id) BETWEEN 1 AND 256)),
  session_id TEXT CHECK (session_id IS NULL OR (typeof(session_id) = 'text' AND length(session_id) BETWEEN 1 AND 256)),
  prompt_id TEXT CHECK (prompt_id IS NULL OR (typeof(prompt_id) = 'text' AND length(prompt_id) BETWEEN 1 AND 256)),
  tool_name TEXT CHECK (tool_name IS NULL OR (typeof(tool_name) = 'text' AND length(tool_name) BETWEEN 1 AND 256)),
  skill_name TEXT CHECK (skill_name IS NULL OR (typeof(skill_name) = 'text' AND length(skill_name) BETWEEN 1 AND 256)),
  command_name TEXT CHECK (command_name IS NULL OR (typeof(command_name) = 'text' AND length(command_name) BETWEEN 1 AND 256)),
  mcp_server TEXT CHECK (mcp_server IS NULL OR (typeof(mcp_server) = 'text' AND length(mcp_server) BETWEEN 1 AND 256)),
  mcp_tool TEXT CHECK (mcp_tool IS NULL OR (typeof(mcp_tool) = 'text' AND length(mcp_tool) BETWEEN 1 AND 256)),
  model TEXT CHECK (model IS NULL OR (typeof(model) = 'text' AND length(model) BETWEEN 1 AND 256)),
  success INTEGER CHECK (success IS NULL OR success IN (0, 1)),
  decision TEXT CHECK (decision IS NULL OR (typeof(decision) = 'text' AND length(decision) BETWEEN 1 AND 64)),
  duration_ms REAL CHECK (duration_ms IS NULL OR duration_ms BETWEEN 0 AND 1000000000000),
  cost_usd REAL CHECK (cost_usd IS NULL OR cost_usd BETWEEN 0 AND 1000000000),
  input_tokens INTEGER CHECK (input_tokens IS NULL OR (typeof(input_tokens) = 'integer' AND input_tokens BETWEEN 0 AND 1000000000000)),
  output_tokens INTEGER CHECK (output_tokens IS NULL OR (typeof(output_tokens) = 'integer' AND output_tokens BETWEEN 0 AND 1000000000000)),
  cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR (typeof(cache_read_tokens) = 'integer' AND cache_read_tokens BETWEEN 0 AND 1000000000000)),
  cache_creation_tokens INTEGER CHECK (cache_creation_tokens IS NULL OR (typeof(cache_creation_tokens) = 'integer' AND cache_creation_tokens BETWEEN 0 AND 1000000000000)),
  error_type TEXT CHECK (error_type IS NULL OR (typeof(error_type) = 'text' AND length(error_type) BETWEEN 1 AND 256)),
  error_message TEXT CHECK (error_message IS NULL OR (typeof(error_message) = 'text' AND length(error_message) <= 2048)),
  body_text TEXT CHECK (body_text IS NULL OR (typeof(body_text) = 'text' AND length(body_text) <= 4096)),
  attributes_json TEXT NOT NULL CHECK (json_valid(attributes_json) AND json_type(attributes_json) = 'object' AND length(attributes_json) <= 16384),
  PRIMARY KEY (id),
  UNIQUE (id, org_id)
);

CREATE INDEX idx_otel_events_org_observed ON otel_events (org_id, observed_at DESC, id DESC);
CREATE INDEX idx_otel_events_org_event_observed ON otel_events (org_id, event_name, observed_at DESC);
CREATE INDEX idx_otel_events_org_skill_observed ON otel_events (org_id, skill_name, observed_at DESC);
CREATE INDEX idx_otel_events_org_user_observed ON otel_events (org_id, user_email, observed_at DESC);
CREATE INDEX idx_otel_events_org_session ON otel_events (org_id, session_id);
CREATE INDEX idx_otel_events_org_received ON otel_events (org_id, received_at);

CREATE TABLE otel_metrics (
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND instr(id, char(0)) = 0 AND length(id) BETWEEN 1 AND 256 AND substr(id, 1, 1) GLOB '[A-Za-z0-9]' AND id NOT GLOB '*[^A-Za-z0-9._-]*'),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  recorded_at INTEGER NOT NULL CHECK (typeof(recorded_at) = 'integer' AND recorded_at BETWEEN 0 AND 9007199254740991),
  start_at INTEGER CHECK (start_at IS NULL OR (typeof(start_at) = 'integer' AND start_at BETWEEN 0 AND 9007199254740991)),
  received_at INTEGER NOT NULL CHECK (typeof(received_at) = 'integer' AND received_at BETWEEN 0 AND 9007199254740991),
  service_name TEXT CHECK (service_name IS NULL OR (typeof(service_name) = 'text' AND length(service_name) BETWEEN 1 AND 256)),
  service_version TEXT CHECK (service_version IS NULL OR (typeof(service_version) = 'text' AND length(service_version) BETWEEN 1 AND 128)),
  metric_name TEXT NOT NULL CHECK (typeof(metric_name) = 'text' AND instr(metric_name, char(0)) = 0 AND length(metric_name) BETWEEN 1 AND 256),
  metric_unit TEXT CHECK (metric_unit IS NULL OR (typeof(metric_unit) = 'text' AND length(metric_unit) <= 64)),
  metric_type TEXT NOT NULL CHECK (metric_type IN ('sum', 'gauge', 'histogram', 'exponential_histogram', 'summary')),
  temporality TEXT CHECK (temporality IS NULL OR temporality IN ('delta', 'cumulative')),
  is_monotonic INTEGER CHECK (is_monotonic IS NULL OR is_monotonic IN (0, 1)),
  value REAL,
  point_count INTEGER CHECK (point_count IS NULL OR (typeof(point_count) = 'integer' AND point_count >= 0)),
  user_email TEXT CHECK (user_email IS NULL OR (typeof(user_email) = 'text' AND length(user_email) BETWEEN 1 AND 320)),
  session_id TEXT CHECK (session_id IS NULL OR (typeof(session_id) = 'text' AND length(session_id) BETWEEN 1 AND 256)),
  model TEXT CHECK (model IS NULL OR (typeof(model) = 'text' AND length(model) BETWEEN 1 AND 256)),
  attributes_json TEXT NOT NULL CHECK (json_valid(attributes_json) AND json_type(attributes_json) = 'object' AND length(attributes_json) <= 16384),
  CHECK (value IS NOT NULL OR point_count IS NOT NULL),
  PRIMARY KEY (id),
  UNIQUE (id, org_id)
);

CREATE INDEX idx_otel_metrics_org_recorded ON otel_metrics (org_id, recorded_at DESC, id DESC);
CREATE INDEX idx_otel_metrics_org_name_recorded ON otel_metrics (org_id, metric_name, recorded_at DESC);
CREATE INDEX idx_otel_metrics_org_received ON otel_metrics (org_id, received_at);
