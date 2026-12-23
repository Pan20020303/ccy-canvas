package infrastructure

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/workspace/domain"
)

var (
	ErrCanvasVersionConflict = errors.New("canvas version conflict")
	ErrCanvasEditDenied      = errors.New("canvas edit access denied")
	ErrCanvasVersionNotFound = errors.New("canvas version not found in project")
)

type VersionResult struct {
	ID      string // The new restore point, including the automatic backup on restore.
	Version int32
}

func (r *Repository) SaveVersion(ctx context.Context, projectID, userID, label string, expected int32) (VersionResult, error) {
	return r.writeVersion(ctx, projectID, userID, label, expected, pgtype.UUID{})
}

func (r *Repository) RestoreVersion(ctx context.Context, projectID, userID, versionID string, expected int32) (VersionResult, error) {
	target, err := parsePgUUID(versionID)
	if err != nil {
		return VersionResult{}, ErrCanvasVersionNotFound
	}
	return r.writeVersion(ctx, projectID, userID, "恢复前自动备份", expected, target)
}

// Lock the project and member until commit so a revoked or downgraded member
// cannot race the backup. Owners can edit private projects too.
func lockVersionEditor(ctx context.Context, q *sqlc.Queries, pid, uid pgtype.UUID) error {
	project, err := q.LockVersionProject(ctx, pid)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrCanvasEditDenied
	}
	if err != nil {
		return err
	}
	if project.OwnerID == uid {
		return nil
	}
	if !project.IsCollaborative {
		return ErrCanvasEditDenied
	}
	role, err := q.LockVersionMember(ctx, pid, uid)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrCanvasEditDenied
	}
	if err != nil {
		return err
	}
	if !domain.CanEditCanvas(role) {
		return ErrCanvasEditDenied
	}
	return nil
}

// Named save and restore both back up exactly the caller's loaded revision.
// If the snapshot doesn't exist yet, the ordinary CAS still protects a
// concurrent first save. Pruning is last so even the oldest target is readable.
func (r *Repository) writeVersion(ctx context.Context, projectID, userID, label string, expected int32, target pgtype.UUID) (VersionResult, error) {
	pid, err := parsePgUUID(projectID)
	if err != nil {
		return VersionResult{}, ErrCanvasVersionNotFound
	}
	uid, err := parsePgUUID(userID)
	if err != nil {
		return VersionResult{}, ErrCanvasEditDenied
	}
	var result VersionResult
	err = r.q.InTransaction(ctx, func(q *sqlc.Queries) error {
		if err := lockVersionEditor(ctx, q, pid, uid); err != nil {
			return err
		}
		var source sqlc.GetCanvasVersionRow
		if target.Valid {
			row, err := q.GetCanvasVersion(ctx, target, pid)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrCanvasVersionNotFound
			}
			if err != nil {
				return err
			}
			source = row
		}
		backup, err := q.BackupCanvasVersion(ctx, sqlc.BackupCanvasVersionParams{
			ProjectID: pid, CreatedBy: uid, Label: label, ExpectedVersion: expected,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCanvasVersionConflict
		}
		if err != nil {
			return err
		}
		result = VersionResult{ID: uuidStr(backup), Version: expected}
		if target.Valid {
			snapshot, err := NewRepository(q).SaveCanvasSnapshotVersioned(ctx, projectID, userID, source.Nodes, source.Edges, source.Groups, expected)
			if err != nil {
				return err
			}
			result.Version = snapshot.Version
		}
		return q.PruneCanvasVersions(ctx, pid, maxCanvasVersions, backup)
	})
	if err != nil {
		return VersionResult{}, err
	}
	return result, nil
}

// Versioned browser saves cannot overwrite a snapshot loaded by another editor.
// The unversioned internal copy helper remains available for creating projects.
func (r *Repository) SaveCanvasSnapshotVersioned(ctx context.Context, projectID, userID string, nodes, edges, groups json.RawMessage, expectedVersion int32) (*domain.CanvasSnapshot, error) {
	pid, err := parsePgUUID(projectID)
	if err != nil {
		return nil, err
	}
	uid, err := parsePgUUID(userID)
	if err != nil {
		return nil, err
	}
	normalized := func(raw json.RawMessage) []byte {
		if len(raw) == 0 {
			return []byte("[]")
		}
		return []byte(raw)
	}
	s, err := r.q.SaveCanvasSnapshotVersioned(ctx, sqlc.SaveCanvasSnapshotVersionedParams{ProjectID: pid, UserID: uid, Nodes: normalized(nodes), Edges: normalized(edges), Groups: normalized(groups), ExpectedVersion: expectedVersion})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrCanvasVersionConflict
	}
	if err != nil {
		return nil, err
	}
	snap := toSnapshot(sqlc.CanvasSnapshot{
		ID: s.ID, ProjectID: s.ProjectID, UserID: s.UserID,
		Nodes: s.Nodes, Edges: s.Edges, Groups: s.Groups,
		Version: s.Version, CreatedAt: s.CreatedAt,
	})
	return &snap, nil
}
