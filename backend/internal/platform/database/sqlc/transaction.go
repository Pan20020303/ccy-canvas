package sqlc

import (
	"context"
	"errors"
)

// InTransaction binds all callback queries to one connection. The separate
// rollback context also covers a disconnected HTTP caller.
func (q *Queries) InTransaction(ctx context.Context, fn func(*Queries) error) error {
	db, ok := q.db.(transactionBeginner)
	if !ok {
		return errors.New("database does not support transactions")
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(context.Background())
	if err := fn(q.WithTx(tx)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
