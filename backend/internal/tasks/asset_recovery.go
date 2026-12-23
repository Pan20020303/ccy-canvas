package tasks

import (
	"context"
	"errors"
	"mime"
	"path/filepath"
	"time"

	"ccy-canvas/backend/internal/platform/database/sqlc"
	"github.com/hibiken/asynq"
)

type assetInspector interface {
	GetTaskInfo(string, string) (*asynq.TaskInfo, error)
	RunTask(string, string) error
}

func resumeArchivedTransfer(i assetInspector, id string) error {
	info, err := i.GetTaskInfo("asset", id)
	if err != nil {
		return err
	}
	if info.State == asynq.TaskStateArchived && info.Type == TaskTypeAssetPersist {
		return i.RunTask("asset", id)
	}
	return nil
}

func transferPayload(row sqlc.LoadGenerationAssetRow) AssetPersistPayload {
	return AssetPersistPayload{
		LogID: row.ID.String(), UserID: row.UserID.String(), NodeID: row.NodeID,
		ProjectID: row.ProjectID, ServiceType: row.ServiceType,
		StagingPath: row.StagingPath, StagingURL: row.StagingUrl, COSKey: row.CosKey,
		ContentType: mime.TypeByExtension(filepath.Ext(row.CosKey)),
		EnqueuedAt:  row.PersistingSince.Time.Unix(), Retry: true,
	}
}

type assetClaims interface {
	ClaimAssetTransfers(context.Context) ([]sqlc.LoadGenerationAssetRow, error)
}

func (q *Queue) RecoverAssetTransfers(ctx context.Context, db assetClaims) error {
	return recoverTransfers(ctx, db, q.EnqueueAssetPersist)
}

func recoverTransfers(ctx context.Context, db assetClaims, enqueue func(context.Context, AssetPersistPayload) (string, error)) error {
	rows, err := db.ClaimAssetTransfers(ctx)
	if err != nil {
		return err
	}
	var failures []error
	for _, row := range rows {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		p := transferPayload(row)
		// Use the original staging timestamp even after Redis data loss.
		if p.EnqueuedAt <= 0 {
			p.EnqueuedAt = time.Now().Unix()
		}
		if _, err := enqueue(ctx, p); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
