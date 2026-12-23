package sqlc

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// A crash immediately after commit can leave a task without an enqueue ACK.
// Expire only queues that never started. The guarded update races the same row
// as ClaimGenerationExecution; a delayed Redis delivery then sees terminal state.
const expireUnconfirmedGeneration = `
UPDATE generation_logs SET status='error',error_msg='任务入队未获确认，积分已退回，请重试'
WHERE id=$1 AND status='queued' AND asynq_task_id=''
AND COALESCE(request_payload->>'_execution_started_at','')=''
AND created_at < now()-interval '5 minutes'`

type CreditReconciliation struct {
	Refunded int
	Review   []string
}

// Each correction has its own short transaction. A broken account cannot
// roll back refunds for other users. Concurrent replicas use the same guards.
func (q *Queries) ReconcileGenerationCredits(ctx context.Context) (CreditReconciliation, error) {
	var result CreditReconciliation
	rows, err := q.db.Query(ctx, `
SELECT r.id, r.stream_deadline IS NOT NULL,COALESCE(g.status,'missing')
FROM generation_credit_reservations r
LEFT JOIN generation_logs g ON g.id=r.id
WHERE r.status='reserved' AND (
  r.stream_deadline<now() OR (r.stream_deadline IS NULL AND (
    (g.status='queued' AND g.asynq_task_id='' AND g.created_at<now()-interval '5 minutes'
     AND COALESCE(g.request_payload->>'_execution_started_at','')='')
    OR g.id IS NULL OR g.status IN ('success','cancelled','error','dead')
  ))
)
ORDER BY r.created_at LIMIT 100`)
	if err != nil {
		return result, err
	}
	type candidate struct {
		id     pgtype.UUID
		stream bool
		status string
	}
	var items []candidate
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.id, &c.stream, &c.status); err != nil {
			rows.Close()
			return result, err
		}
		items = append(items, c)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return result, err
	}
	var failures []error
	for _, c := range items {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		var changed bool
		switch {
		case c.stream:
			changed, err = q.expireStream(ctx, c.id)
		case c.status == "queued":
			var n int64
			n, err = q.failGeneration(ctx, c.id, expireUnconfirmedGeneration, c.id)
			changed = n == 1
		default:
			// A previous release may have settled without a correlated ledger
			// ID. Never guess whether to refund a second time. Record review
			// durably, and alert only the first API replica that marks it.
			var state string
			err = q.db.QueryRow(ctx, `UPDATE generation_credit_reservations r
SET status=CASE WHEN g.status='success' OR (g.asset_status='cos_failed' AND g.result_url<>'') THEN 'charged' ELSE 'review' END,
settled_at=now()
FROM (SELECT status,asset_status,result_url FROM generation_logs WHERE id=$1
      UNION ALL SELECT 'missing','','' WHERE NOT EXISTS(SELECT 1 FROM generation_logs WHERE id=$1)) g
WHERE r.id=$1 AND r.status='reserved' AND g.status IN ('success','error','cancelled','dead','missing')
RETURNING r.status`, c.id).Scan(&state)
			if errors.Is(err, pgx.ErrNoRows) {
				err = nil
			}
			if state == "review" {
				result.Review = append(result.Review, c.id.String())
			}
		}
		if err != nil {
			failures = append(failures, fmt.Errorf("reservation %s: %w", c.id.String(), err))
			continue
		}
		if changed {
			result.Refunded++
		}
	}
	return result, errors.Join(failures...)
}

func (q *Queries) expireStream(ctx context.Context, id pgtype.UUID) (bool, error) {
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(context.Background())
	changed, err := settleReceipt(ctx, tx, id, true, true, "refund: abandoned text stream "+id.String())
	if err != nil {
		return false, err
	}
	return changed, tx.Commit(ctx)
}
