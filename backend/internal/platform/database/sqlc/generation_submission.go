package sqlc

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

var ErrGenerationRequestConflict = errors.New("request_id belongs to a different generation")

type GenerationSubmission struct {
	GetInflightGenerationLogByNodeParams
	RequestID pgtype.UUID
}

// Request IDs replay even a completed job, but must never expose a job from a
// different user or canvas. Legacy rows without a fingerprint fail closed.
func (q *Queries) findGenerationByRequest(ctx context.Context, in GenerationSubmission) (pgtype.UUID, error) {
	var id pgtype.UUID
	err := q.db.QueryRow(ctx, `
SELECT CASE WHEN user_id = $2
             AND COALESCE(request_payload->>'project_id', request_payload->>'ProjectID', '') = $3::text
             AND request_payload->>'_generation_input_key' = $4::text
            THEN id END
FROM generation_logs WHERE request_id = $1`,
		in.RequestID, in.UserID, in.ProjectID, in.InputKey).Scan(&id)
	if err == nil && !id.Valid {
		return pgtype.UUID{}, ErrGenerationRequestConflict
	}
	return id, err
}

// FindGenerationReplay returns an invalid ID when a submission can proceed.
func (q *Queries) FindGenerationReplay(ctx context.Context, in GenerationSubmission) (pgtype.UUID, error) {
	id, err := q.findGenerationByRequest(ctx, in)
	if errors.Is(err, pgx.ErrNoRows) && strings.TrimSpace(in.NodeID) != "" {
		id, err = q.GetInflightGenerationLogByNode(ctx, in.GetInflightGenerationLogByNodeParams)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.UUID{}, nil
	}
	return id, err
}

// CreateGenerationOnce returns created=false for a concurrent duplicate. The
// advisory lock only spans database work. It serializes identical inputs across
// API replicas even when clients generate a different request ID on every click.
func (q *Queries) CreateGenerationOnce(ctx context.Context, in GenerationSubmission, payload []byte, queued bool) (pgtype.UUID, bool, error) {
	db, ok := q.db.(transactionBeginner)
	if !ok {
		return pgtype.UUID{}, false, errors.New("generation submission requires transactions")
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return pgtype.UUID{}, false, err
	}
	defer tx.Rollback(context.Background())
	queries := q.WithTx(tx)
	if strings.TrimSpace(in.NodeID) != "" {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", in.InputKey); err != nil {
			return pgtype.UUID{}, false, err
		}
		id, err := queries.FindGenerationReplay(ctx, in)
		if err != nil || id.Valid {
			return id, false, err
		}
	}
	status := "pending"
	if queued {
		status = "queued"
	}
	var id pgtype.UUID
	err = tx.QueryRow(ctx, `
INSERT INTO generation_logs (
    user_id, node_id, service_type, model, prompt, status,
    result_url, error_msg, duration_ms, request_id, request_payload
)
VALUES ($1, $2, $3, $4, $5, $6, '', '', 0, $7,
        $8::jsonb || jsonb_build_object('_generation_input_key', $9::text))
ON CONFLICT (request_id) WHERE request_id IS NOT NULL DO NOTHING
RETURNING id`, in.UserID, in.NodeID, in.ServiceType, in.Model, in.Prompt, status,
		in.RequestID, payload, in.InputKey).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		// A different input can race under the same UUID and a different lock.
		id, err = queries.findGenerationByRequest(ctx, in)
		return id, false, err
	}
	if err != nil {
		return pgtype.UUID{}, false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return pgtype.UUID{}, false, err
	}
	return id, true, nil
}
