-- Opt-in record of OTLP metric data points the receiver did not store (ADR-0030 D7). Requires
-- the `otel` set. One row per Organization, service, environment, metric and 5-minute bucket of
-- the lost points' first time, merged on conflict: never one row per lost point and never a
-- metric value. Empty service, environment and metric together stand for every scope of the
-- Organization; an empty Organization as well stands for every Organization.
CREATE TABLE otel_metric_losses (
  org_id TEXT NOT NULL CHECK (typeof(org_id) = 'text' AND instr(org_id, char(0)) = 0 AND length(org_id) <= 256),
  service_name TEXT NOT NULL CHECK (typeof(service_name) = 'text' AND length(service_name) <= 256),
  environment TEXT NOT NULL CHECK (typeof(environment) = 'text' AND length(environment) <= 256),
  metric_name TEXT NOT NULL CHECK (typeof(metric_name) = 'text' AND length(metric_name) <= 256),
  bucket_start INTEGER NOT NULL CHECK (typeof(bucket_start) = 'integer' AND bucket_start BETWEEN 0 AND 9007199254740991 AND bucket_start % 300000 = 0),
  first_at INTEGER NOT NULL CHECK (typeof(first_at) = 'integer' AND first_at BETWEEN bucket_start AND bucket_start + 299999),
  last_at INTEGER NOT NULL CHECK (typeof(last_at) = 'integer' AND last_at BETWEEN first_at AND 9007199254740991),
  rejected_points INTEGER NOT NULL CHECK (typeof(rejected_points) = 'integer' AND rejected_points BETWEEN 1 AND 9007199254740991),
  received_at INTEGER NOT NULL CHECK (typeof(received_at) = 'integer' AND received_at BETWEEN 0 AND 9007199254740991),
  CHECK ((service_name = '') = (environment = '') AND (service_name = '') = (metric_name = '')),
  CHECK (org_id <> '' OR service_name = ''),
  PRIMARY KEY (org_id, service_name, environment, metric_name, bucket_start)
);

CREATE INDEX idx_otel_metric_losses_scope_last ON otel_metric_losses (org_id, service_name, environment, metric_name, last_at);
CREATE INDEX idx_otel_metric_losses_org_received ON otel_metric_losses (org_id, received_at);

-- Losses are recorded only once a receiver that writes these markers serves the database, which
-- may come after this migration. Until then one permanent row marks every time of every
-- Organization as possibly lost; that receiver closes it at its first request.
INSERT INTO otel_metric_losses (org_id, service_name, environment, metric_name, bucket_start, first_at, last_at, rejected_points, received_at)
VALUES ('', '', '', '', 0, 0, 9007199254740991, 1, unixepoch() * 1000);
