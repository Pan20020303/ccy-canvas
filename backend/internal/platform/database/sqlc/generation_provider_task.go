package sqlc

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
)

// All adapters write the same checkpoint. Mirror the two legacy fields while
// older workers can still drain tasks or be restored by a rolling rollback.
func (q *Queries) SetGenerationLogUpstreamTask(ctx context.Context, logID pgtype.UUID, providerID, taskID string) error {
	_, err := q.db.Exec(ctx, `UPDATE generation_logs SET request_payload =
		COALESCE(request_payload, '{}'::jsonb) || jsonb_build_object('_upstream_task',
		jsonb_build_object('provider_config_id', $2::text, 'task_id', $3::text, 'recorded_at', NOW()),
		'_upstream_provider_id', $2::text, '_upstream_task_id', $3::text)
		WHERE id=$1`, logID, providerID, taskID)
	return err
}
