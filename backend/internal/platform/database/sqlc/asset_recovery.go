package sqlc

import "context"

// The staging row is also a durable outbox. Claim a bounded set atomically
// across replicas. A crash after this UPDATE just expires the short lease.
const claimAssetTransfers = `
WITH candidates AS (
    SELECT id FROM generation_logs
    WHERE status = 'persisting' AND asset_status = 'persisting'
      AND COALESCE(asset_last_attempt_at, asset_persisting_since, created_at) < NOW() - interval '2 minutes'
      AND staging_path <> '' AND cos_key <> ''
    ORDER BY asset_last_attempt_at NULLS FIRST
    LIMIT 32 FOR UPDATE SKIP LOCKED
)
UPDATE generation_logs AS g SET asset_last_attempt_at=NOW(),
    asset_persisting_since=COALESCE(g.asset_persisting_since, g.asset_last_attempt_at, NOW())
FROM candidates c WHERE g.id=c.id
RETURNING g.id, g.user_id, g.node_id, g.service_type, g.staging_path,
          g.staging_url, g.cos_key, g.status, g.asset_persisting_since,
          COALESCE(g.request_payload->>'project_id', g.request_payload->>'ProjectID', ''), g.asset_retry_count
`

func (q *Queries) ClaimAssetTransfers(ctx context.Context) ([]LoadGenerationAssetRow, error) {
	rows, err := q.db.Query(ctx, claimAssetTransfers)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []LoadGenerationAssetRow
	for rows.Next() {
		var i LoadGenerationAssetRow
		if err := rows.Scan(&i.ID, &i.UserID, &i.NodeID, &i.ServiceType, &i.StagingPath, &i.StagingUrl, &i.CosKey, &i.Status, &i.PersistingSince, &i.ProjectID, &i.RetryCount); err != nil {
			return nil, err
		}
		out = append(out, i)
	}
	return out, rows.Err()
}
