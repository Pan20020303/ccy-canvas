package sqlc

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

func (q *Queries) beginGeneration(ctx context.Context) (pgx.Tx, error) {
	db, ok := q.db.(transactionBeginner)
	if !ok {
		return nil, errors.New("generation billing requires database transactions")
	}
	return db.Begin(ctx)
}

type generationReceipt struct {
	UserID, ProjectID pgtype.UUID
	Amount            int32
	Scope             string
}

// Never copy the full request (potentially large references) on settlement.
const billingProjection = `jsonb_build_object(
 '_credit_receipt',request_payload->'_credit_receipt',
 'credit_reserved',request_payload->'credit_reserved',
 'CreditCost',request_payload->'CreditCost',
 'CreditScope',request_payload->'CreditScope',
 'project_id',COALESCE(request_payload->>'project_id',request_payload->>'ProjectID'))`

// Success, or a delivered local preview whose promotion is exhausted. Update
// the log before acquiring the receipt lock, as cancellation and failure do.
func (q *Queries) completeGeneration(ctx context.Context, query string, args ...any) error {
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	var id, userID pgtype.UUID
	var payload []byte
	var failed bool
	err = tx.QueryRow(ctx, query+" RETURNING id,user_id,"+billingProjection+", status='error' AND result_url=''", args...).Scan(&id, &userID, &payload, &failed)
	if err != nil {
		return err
	}
	if err = settleTaskCredit(ctx, tx, id, userID, payload, failed, "refund: empty result "+id.String()); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (c GenerationCharge) reserve(ctx context.Context, tx pgx.Tx, id, userID pgtype.UUID, projectID string, streamBudget time.Duration) (string, error) {
	if c.Amount == 0 {
		return "", nil
	}
	if c.Amount < 0 || c.Reserve == nil || !userID.Valid {
		return "", errors.New("invalid generation charge")
	}
	scope, err := c.Reserve(ctx, tx, id)
	if err != nil {
		return "", err
	}
	var pid pgtype.UUID
	if projectID != "" {
		if err = pid.Scan(projectID); err != nil {
			return "", err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO generation_credit_reservations
(id,user_id,project_id,scope,amount,stream_deadline)
VALUES ($1,$2,$3,$4,$5,CASE WHEN $6::bigint>0 THEN now()+$6::bigint*interval '1 second' END)`,
		id, userID, pid, scope, c.Amount, int64(streamBudget/time.Second))
	return scope, err
}

var ErrStreamAlreadySubmitted = errors.New("stream request already submitted")

// Text streams have no generation log. Use a short-lived receipt and a
// server-defined deadline so an interrupted API process cannot strand a debit.
func (q *Queries) ReserveTextStream(ctx context.Context, userID pgtype.UUID, projectID, requestID string, charge GenerationCharge, budget time.Duration) (pgtype.UUID, error) {
	if budget < time.Second || charge.Amount <= 0 {
		return pgtype.UUID{}, errors.New("invalid stream reservation")
	}
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return pgtype.UUID{}, err
	}
	defer tx.Rollback(context.Background())
	id := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	if requestID != "" {
		// Streams cannot replay already emitted tokens. Collapse a retried
		// HTTP body to the same owner-scoped receipt without a second debit.
		digest := sha256.Sum256([]byte("stream\x00" + userID.String() + "\x00" + requestID))
		copy(id.Bytes[:], digest[:16])
		if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(2,hashtext($1::text))", id.String()); err != nil {
			return pgtype.UUID{}, err
		}
		var exists bool
		if err = tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM generation_credit_reservations WHERE id=$1)", id).Scan(&exists); err != nil {
			return pgtype.UUID{}, err
		}
		if exists {
			return pgtype.UUID{}, ErrStreamAlreadySubmitted
		}
	}
	if _, err = charge.reserve(ctx, tx, id, userID, projectID, budget); err != nil {
		return pgtype.UUID{}, err
	}
	return id, tx.Commit(ctx)
}

func (q *Queries) SettleTextStream(ctx context.Context, id pgtype.UUID, refund bool, reason string) error {
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	if _, err = settleReceipt(ctx, tx, id, true, refund, reason); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Exactly one caller can move a receipt out of reserved. Account, ledger
// and terminal task state commit together, including after a lost commit ACK.
func settleReceipt(ctx context.Context, tx pgx.Tx, id pgtype.UUID, stream, refund bool, reason string) (bool, error) {
	status := "charged"
	if refund {
		status = "refunded"
	}
	var r generationReceipt
	err := tx.QueryRow(ctx, `UPDATE generation_credit_reservations SET status=$2, settled_at=now()
WHERE id=$1 AND status='reserved' AND (stream_deadline IS NOT NULL)=$3
RETURNING user_id,project_id,scope,amount`, id, status, stream).Scan(&r.UserID, &r.ProjectID, &r.Scope, &r.Amount)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil || !refund {
		return err == nil, err
	}
	return true, refundGeneration(ctx, tx, id, r, reason)
}

func refundGeneration(ctx context.Context, tx pgx.Tx, id pgtype.UUID, r generationReceipt, reason string) error {
	if r.Amount <= 0 || !r.UserID.Valid {
		return errors.New("invalid generation refund")
	}
	switch r.Scope {
	case "personal":
		account, err := New(tx).AdjustCreditBalance(ctx, AdjustCreditBalanceParams{UserID: r.UserID, CurrentBalance: r.Amount})
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO credit_ledger_entries
(user_id,account_id,type,amount,balance_after,reason,generation_job_id)
VALUES ($1,$2,'refund',$3,$4,$5,$6)`, r.UserID, account.ID, r.Amount, account.CurrentBalance, reason, id)
		return err
	case "project":
		if !r.ProjectID.Valid {
			return errors.New("reserved project account is unavailable")
		}
		return refundProjectGeneration(ctx, tx, id, r.ProjectID, r.UserID, r.Amount, reason)
	}
	return errors.New("reserved credit scope is unavailable")
}

// Older tasks had no receipt. Their guarded transition is the only right
// to refund. Never infer a debit from a configured price alone.
func settleTaskCredit(ctx context.Context, tx pgx.Tx, id, userID pgtype.UUID, payload []byte, refund bool, reason string) error {
	var p struct {
		CreditCost      int32
		CreditScope     string
		CreditReserved  bool   `json:"credit_reserved"`
		ProjectID       string `json:"project_id"`
		LegacyProjectID string `json:"ProjectID"`
		Receipt         bool   `json:"_credit_receipt"`
	}
	if len(payload) > 0 {
		if err := json.Unmarshal(payload, &p); err != nil {
			return err
		}
	}
	if p.Receipt {
		settled, err := settleReceipt(ctx, tx, id, false, refund, reason)
		if err != nil {
			return err
		}
		if !settled {
			return fmt.Errorf("missing or inactive generation receipt %s", id.String())
		}
		return nil
	}
	if !refund || !p.CreditReserved || p.CreditCost <= 0 {
		return nil
	}
	r := generationReceipt{UserID: userID, Scope: p.CreditScope, Amount: p.CreditCost}
	if r.Scope == "project" {
		if p.ProjectID == "" {
			p.ProjectID = p.LegacyProjectID
		}
		if err := r.ProjectID.Scan(p.ProjectID); err != nil {
			return err
		}
	}
	return refundGeneration(ctx, tx, id, r, reason)
}

// All terminal failure paths pass through this transaction, including
// the reaper and failures that occur between a durable INSERT and Redis.
func (q *Queries) failGeneration(ctx context.Context, id pgtype.UUID, query string, args ...any) (int64, error) {
	tx, err := q.beginGeneration(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(context.Background())
	var userID pgtype.UUID
	var payload []byte
	err = tx.QueryRow(ctx, query+" RETURNING user_id,"+billingProjection, args...).Scan(&userID, &payload)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if err = settleTaskCredit(ctx, tx, id, userID, payload, true, "refund: generation failed "+id.String()); err != nil {
		return 0, err
	}
	if err = tx.Commit(ctx); err != nil {
		return 0, err
	}
	return 1, nil
}

// Redis can acknowledge too late. Never refund a job the worker already owns.
func (q *Queries) FailUnclaimedGeneration(ctx context.Context, id pgtype.UUID, msg string) (bool, error) {
	n, err := q.failGeneration(ctx, id, `UPDATE generation_logs SET status='error',error_msg=$2
WHERE id=$1 AND status='queued' AND COALESCE(request_payload->>'_execution_started_at','')=''`, id, msg)
	return n == 1, err
}
