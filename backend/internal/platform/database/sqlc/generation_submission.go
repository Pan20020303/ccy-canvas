package sqlc

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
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
FROM generation_logs WHERE id=COALESCE(
 (SELECT id FROM generation_logs WHERE request_id=$1),
 (SELECT generation_id FROM generation_request_aliases WHERE request_id=$1))`,
		in.RequestID, in.UserID, in.ProjectID, in.InputKey).Scan(&id)
	if err == nil && !id.Valid {
		return pgtype.UUID{}, ErrGenerationRequestConflict
	}
	return id, err
}

// FindGenerationReplay is the read-only preflight fast path. A second
// request ID coalescing by node must be durably recorded in the transaction.
func (q *Queries) FindGenerationReplay(ctx context.Context, in GenerationSubmission) (pgtype.UUID, error) {
	id, err := q.findGenerationByRequest(ctx, in)
	if errors.Is(err, pgx.ErrNoRows) {
		return pgtype.UUID{}, nil
	}
	return id, err
}

// GenerationReserve must only perform database work in the provided tx.
// It is invoked once, after both idempotency checks and before insertion.
type GenerationReserve func(ctx context.Context, tx pgx.Tx, id pgtype.UUID) (string, error)

type GenerationCharge struct {
	Amount  int32
	Reserve GenerationReserve
}

func (q *Queries) CreateGenerationOnce(ctx context.Context, in GenerationSubmission, payload []byte, queued bool, charge GenerationCharge) (pgtype.UUID, bool, error) {
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return pgtype.UUID{}, false, err
	}
	defer tx.Rollback(context.Background())
	queries := q.WithTx(tx)
	// Serialize an ID even if competing clients changed the body or omitted
	// the node. Separate namespaces prevent cycles with content locks.
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(1, hashtext($1::text))", in.RequestID.String()); err != nil {
		return pgtype.UUID{}, false, err
	}
	if id, err := queries.FindGenerationReplay(ctx, in); err != nil || id.Valid {
		return id, false, err
	}
	if strings.TrimSpace(in.NodeID) != "" {
		if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", in.InputKey); err != nil {
			return pgtype.UUID{}, false, err
		}
		id, err := queries.GetInflightGenerationLogByNode(ctx, in.GetInflightGenerationLogByNodeParams)
		if err == nil {
			if _, err = tx.Exec(ctx, `INSERT INTO generation_request_aliases(request_id,generation_id) VALUES ($1,$2)`, in.RequestID, id); err != nil {
				return pgtype.UUID{}, false, err
			}
			return id, false, tx.Commit(ctx)
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return pgtype.UUID{}, false, err
		}
	}
	status := "pending"
	if queued {
		status = "queued"
	}
	id := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	scope, err := charge.reserve(ctx, tx, id, in.UserID, in.ProjectID, 0)
	if err != nil {
		return pgtype.UUID{}, false, err
	}
	payloadSQL := `
INSERT INTO generation_logs (
    id,user_id, node_id, service_type, model, prompt, status,
    result_url, error_msg, duration_ms, request_id, request_payload
)
VALUES ($1,$2,$3,$4,$5,$6,$7,'','',0,$8,
        $9::jsonb || jsonb_build_object('_generation_input_key',$10::text,
            'CreditCost',$11::int,'CreditScope',$12::text,'credit_reserved',$11::int>0,'_credit_receipt',$11::int>0))
ON CONFLICT (request_id) WHERE request_id IS NOT NULL DO NOTHING`
	tag, err := tx.Exec(ctx, payloadSQL, id, in.UserID, in.NodeID, in.ServiceType, in.Model, in.Prompt, status,
		in.RequestID, payload, in.InputKey, charge.Amount, scope)
	if err != nil {
		return pgtype.UUID{}, false, err
	}
	if tag.RowsAffected() == 0 {
		// A rolling-upgrade writer may not take the advisory lock. Roll back
		// this transaction, including its balance change.
		existing, err := queries.findGenerationByRequest(ctx, in)
		return existing, false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return pgtype.UUID{}, false, err
	}
	return id, true, nil
}
