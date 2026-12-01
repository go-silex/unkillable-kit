-- Preserve a provider retry hint so a resumed send cannot precede it.
ALTER TABLE kit_notification_deliveries ADD COLUMN retry_not_before INTEGER
  CHECK (retry_not_before IS NULL OR (typeof(retry_not_before) = 'integer' AND retry_not_before BETWEEN 0 AND 9007199254740991));
ALTER TABLE kit_notification_organization_deliveries ADD COLUMN retry_not_before INTEGER
  CHECK (retry_not_before IS NULL OR (typeof(retry_not_before) = 'integer' AND retry_not_before BETWEEN 0 AND 9007199254740991));
