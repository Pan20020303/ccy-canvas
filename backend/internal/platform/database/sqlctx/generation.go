package sqlctx

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
)

// Only the owner of a durable task or stream may initiate a reserve. All
// balance, quota and ledger mutations use its transaction and job identifier.
type Generation struct {
	Tx pgx.Tx
	ID pgtype.UUID
}

type generationKey struct{}

func WithGeneration(ctx context.Context, tx pgx.Tx, id pgtype.UUID) context.Context {
	return context.WithValue(ctx, generationKey{}, Generation{Tx: tx, ID: id})
}

func GenerationFrom(ctx context.Context) (Generation, bool) {
	v, ok := ctx.Value(generationKey{}).(Generation)
	return v, ok && v.Tx != nil && v.ID.Valid
}
