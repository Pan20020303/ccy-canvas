-- Retries renew the lease, never the initial transfer time. For in-flight
-- legacy jobs only the last observed transfer attempt is known.
ALTER TABLE generation_logs ADD COLUMN IF NOT EXISTS asset_persisting_since timestamptz;
UPDATE generation_logs
SET asset_persisting_since = COALESCE(asset_last_attempt_at, NOW())
WHERE status = 'persisting' AND asset_status = 'persisting'
  AND asset_persisting_since IS NULL;
