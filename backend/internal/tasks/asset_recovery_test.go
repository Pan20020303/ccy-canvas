package tasks

import (
	"context"
	"errors"
	"testing"
	"time"

	"ccy-canvas/backend/internal/platform/database/sqlc"
	"github.com/hibiken/asynq"
	"github.com/jackc/pgx/v5/pgtype"
)

type transferRows []sqlc.LoadGenerationAssetRow

func (r transferRows) ClaimAssetTransfers(context.Context) ([]sqlc.LoadGenerationAssetRow, error) {
	return r, nil
}

func TestRecoverAssetTransfersSurvivesRedisInterruption(t *testing.T) {
	row := sqlc.LoadGenerationAssetRow{ID: pgtype.UUID{Valid: true}, ProjectID: "canvas-B", StagingPath: "path", CosKey: "generated/output.png", PersistingSince: pgtype.Timestamptz{Time: time.Now(), Valid: true}}
	calls := 0
	enqueue := func(ctx context.Context, p AssetPersistPayload) (string, error) {
		calls++
		if !p.Retry || p.ProjectID != row.ProjectID || p.COSKey != row.CosKey || p.StagingPath != "path" || p.LogID != row.ID.String() {
			t.Fatalf("incorrect transfer %+v", p)
		}
		if calls == 1 {
			return "", errors.New("redis unavailable")
		}
		return "asset:" + p.LogID, nil
	}
	if err := recoverTransfers(context.Background(), transferRows{row}, enqueue); err == nil {
		t.Fatal("queue outage hidden")
	}
	if err := recoverTransfers(context.Background(), transferRows{row}, enqueue); err != nil || calls != 2 {
		t.Fatal(err, calls)
	}
}

type transferInspector struct {
	info    asynq.TaskInfo
	resumed int
}

func (i *transferInspector) GetTaskInfo(string, string) (*asynq.TaskInfo, error) { return &i.info, nil }
func (i *transferInspector) RunTask(string, string) error                        { i.resumed++; return nil }

func TestOnlyArchivedTransferCanBeResumed(t *testing.T) {
	for _, tc := range []struct {
		kind  string
		state asynq.TaskState
		want  int
	}{
		{TaskTypeAssetPersist, asynq.TaskStateArchived, 1},
		{TaskTypeAssetPersist, asynq.TaskStateRetry, 0},
		{TaskTypeAssetPersist, asynq.TaskStateActive, 0},
		{"generation", asynq.TaskStateArchived, 0},
	} {
		i := &transferInspector{info: asynq.TaskInfo{Type: tc.kind, State: tc.state}}
		if err := resumeArchivedTransfer(i, "asset:1"); err != nil || i.resumed != tc.want {
			t.Fatalf("%+v: %v", tc, err)
		}
	}
}
