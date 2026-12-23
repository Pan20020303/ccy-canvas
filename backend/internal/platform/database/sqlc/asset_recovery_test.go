package sqlc

import (
	"context"
	"testing"
	"time"
)

func TestTransferClaimLeaseAndTerminalGuard(t *testing.T) {
	q, pool := runtimeTestDB(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
    CREATE TABLE generation_logs(
        id uuid PRIMARY KEY, user_id uuid, node_id text, service_type text, request_payload jsonb,
        created_at timestamptz DEFAULT NOW(), status text, staging_path text, staging_url text,
        cos_key text, asset_status text, asset_retry_count int DEFAULT 0, asset_last_attempt_at timestamptz, asset_persisting_since timestamptz,
        asset_error text, result_url text, cos_url text, cache_hit boolean, duration_ms int, error_msg text
    )`)
	if err != nil {
		t.Fatal(err)
	}
	id := runtimeUUID()
	start := time.Now().Add(-10 * time.Minute).Truncate(time.Second)
	_, err = pool.Exec(ctx, `INSERT INTO generation_logs
        (id,user_id,node_id,service_type,request_payload,status,staging_path,staging_url,cos_key,asset_status,asset_last_attempt_at)
        VALUES ($1,$2,'node','image','{"project_id":"project"}','persisting','file','/uploads/file','key','persisting',$3)`,
		id, runtimeUUID(), start)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := q.ClaimAssetTransfers(ctx)
	if err != nil || len(rows) != 1 || rows[0].ProjectID != "project" || rows[0].ID != id {
		t.Fatal(rows, err)
	}
	if rows, err := q.ClaimAssetTransfers(ctx); err != nil || len(rows) != 0 {
		t.Fatal("double claim", rows, err)
	}
	if !rows[0].PersistingSince.Time.Equal(start) {
		t.Fatal("first claim changed legacy transfer clock", rows)
	}
	if _, err = pool.Exec(ctx, "UPDATE generation_logs SET asset_last_attempt_at=NOW()-interval '3 minutes' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	if rows, err = q.ClaimAssetTransfers(ctx); err != nil || len(rows) != 1 || !rows[0].PersistingSince.Time.Equal(start) {
		t.Fatal("retry reset transfer clock", rows, err)
	}
	if err = q.MarkGenerationLogAssetReady(ctx, MarkGenerationLogAssetReadyParams{ID: id, CosUrl: "ready"}); err != nil {
		t.Fatal(err)
	}
	if err = q.MarkGenerationLogAssetFailed(ctx, id, "cos_failed", "late retry"); err != nil {
		t.Fatal(err)
	}
	if row, err := q.LoadGenerationAsset(ctx, id); err != nil || row.Status != "success" {
		t.Fatal(row, err)
	}
}
