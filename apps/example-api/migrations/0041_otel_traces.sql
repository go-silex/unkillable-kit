-- Opt-in OTLP/HTTP trace spans per Organization (ADR-0030 D6). Requires the `otel` set.
-- A compact structural projection: identifiers, timing, kind, status, technical service,
-- release, environment and closed operation categories. Span names, status messages, URLs,
-- query text, attributes, events and links are never stored.
CREATE TABLE otel_spans (
  id TEXT NOT NULL CHECK (typeof(id) = 'text' AND instr(id, char(0)) = 0 AND length(id) BETWEEN 1 AND 256 AND substr(id, 1, 1) GLOB '[A-Za-z0-9]' AND id NOT GLOB '*[^A-Za-z0-9._-]*'),
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) BETWEEN 1 AND 256),
  trace_id TEXT NOT NULL CHECK (typeof(trace_id) = 'text' AND length(trace_id) = 32 AND trace_id NOT GLOB '*[^0-9a-f]*' AND trace_id <> '00000000000000000000000000000000'),
  span_id TEXT NOT NULL CHECK (typeof(span_id) = 'text' AND length(span_id) = 16 AND span_id NOT GLOB '*[^0-9a-f]*' AND span_id <> '0000000000000000'),
  parent_span_id TEXT CHECK (parent_span_id IS NULL OR (typeof(parent_span_id) = 'text' AND length(parent_span_id) = 16 AND parent_span_id NOT GLOB '*[^0-9a-f]*' AND parent_span_id <> '0000000000000000')),
  start_time_us INTEGER NOT NULL CHECK (typeof(start_time_us) = 'integer' AND start_time_us BETWEEN 1 AND 9007199254740991),
  end_time_us INTEGER NOT NULL CHECK (typeof(end_time_us) = 'integer' AND end_time_us BETWEEN 1 AND 9007199254740991),
  received_at INTEGER NOT NULL CHECK (typeof(received_at) = 'integer' AND received_at BETWEEN 0 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('unspecified', 'internal', 'server', 'client', 'producer', 'consumer')),
  status_code TEXT NOT NULL CHECK (status_code IN ('unset', 'ok', 'error')),
  service_name TEXT CHECK (service_name IS NULL OR (typeof(service_name) = 'text' AND length(service_name) BETWEEN 1 AND 256)),
  service_version TEXT CHECK (service_version IS NULL OR (typeof(service_version) = 'text' AND length(service_version) BETWEEN 1 AND 128)),
  deployment_environment TEXT CHECK (deployment_environment IS NULL OR (typeof(deployment_environment) = 'text' AND length(deployment_environment) BETWEEN 1 AND 128)),
  operation_category TEXT CHECK (operation_category IS NULL OR operation_category IN ('http', 'rpc', 'db', 'messaging', 'gen_ai', 'faas')),
  http_method TEXT CHECK (http_method IS NULL OR http_method IN ('CONNECT', 'DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT', 'QUERY', 'TRACE', '_OTHER')),
  http_status_code INTEGER CHECK (http_status_code IS NULL OR (typeof(http_status_code) = 'integer' AND http_status_code BETWEEN 100 AND 599)),
  CHECK (end_time_us >= start_time_us),
  CHECK (parent_span_id IS NULL OR parent_span_id <> span_id),
  PRIMARY KEY (id),
  UNIQUE (id, org_id),
  UNIQUE (org_id, trace_id, span_id)
);

CREATE INDEX idx_otel_spans_org_trace_start ON otel_spans (org_id, trace_id, start_time_us);
CREATE INDEX idx_otel_spans_org_start ON otel_spans (org_id, start_time_us DESC, id DESC);
CREATE INDEX idx_otel_spans_org_received ON otel_spans (org_id, received_at);
