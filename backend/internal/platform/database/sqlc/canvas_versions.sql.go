// Hand-written to match sqlc conventions (source: db/queries/canvas_versions.sql).
// 项目约定:不整包重跑 sqlc generate,新查询手写补齐。

package sqlc

import (
	"context"

	"github.com/jackc/pgx/v5/pgtype"
)

// Serialize version changes per project. NO KEY UPDATE still permits foreign
// key checks from concurrent first saves, which are resolved by snapshot CAS.
func (q *Queries) LockVersionProject(ctx context.Context, projectID pgtype.UUID) (ProjectOwnerCollabRow, error) {
	var r ProjectOwnerCollabRow
	err := q.db.QueryRow(ctx, getProjectIsCollaborative+" FOR NO KEY UPDATE", projectID).Scan(&r.OwnerID, &r.IsCollaborative)
	return r, err
}

func (q *Queries) LockVersionMember(ctx context.Context, projectID, userID pgtype.UUID) (string, error) {
	var role string
	err := q.db.QueryRow(ctx, getProjectMemberRole+" FOR SHARE", projectID, userID).Scan(&role)
	return role, err
}

const backupCanvasVersion = `-- name: BackupCanvasVersion :one
WITH snapshot AS (
    SELECT nodes, edges, groups, version FROM canvas_snapshots WHERE project_id = $1 FOR UPDATE
)
INSERT INTO canvas_versions (project_id, nodes, edges, groups, label, created_by, created_at)
SELECT $1, COALESCE(s.nodes, '[]'), COALESCE(s.edges, '[]'), COALESCE(s.groups, '[]'), $2, $3, clock_timestamp()
FROM (VALUES (1)) AS seed(n) LEFT JOIN snapshot s ON TRUE
WHERE COALESCE(s.version, 0) = $4::integer
RETURNING id
`

type BackupCanvasVersionParams struct {
	ProjectID       pgtype.UUID
	Label           string
	CreatedBy       pgtype.UUID
	ExpectedVersion int32
}

func (q *Queries) BackupCanvasVersion(ctx context.Context, arg BackupCanvasVersionParams) (pgtype.UUID, error) {
	var id pgtype.UUID
	err := q.db.QueryRow(ctx, backupCanvasVersion, arg.ProjectID, arg.Label, arg.CreatedBy, arg.ExpectedVersion).Scan(&id)
	return id, err
}

const listCanvasVersions = `-- name: ListCanvasVersions :many
SELECT v.id, v.label, v.created_by, v.created_at, COALESCE(u.name, '') AS author_name
FROM canvas_versions v
LEFT JOIN users u ON u.id = v.created_by
WHERE v.project_id = $1
ORDER BY v.created_at DESC
LIMIT 100
`

type ListCanvasVersionsRow struct {
	ID         pgtype.UUID        `json:"id"`
	Label      string             `json:"label"`
	CreatedBy  pgtype.UUID        `json:"created_by"`
	CreatedAt  pgtype.Timestamptz `json:"created_at"`
	AuthorName string             `json:"author_name"`
}

func (q *Queries) ListCanvasVersions(ctx context.Context, projectID pgtype.UUID) ([]ListCanvasVersionsRow, error) {
	rows, err := q.db.Query(ctx, listCanvasVersions, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []ListCanvasVersionsRow{}
	for rows.Next() {
		var i ListCanvasVersionsRow
		if err := rows.Scan(&i.ID, &i.Label, &i.CreatedBy, &i.CreatedAt, &i.AuthorName); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

const getCanvasVersion = `-- name: GetCanvasVersion :one
SELECT nodes, edges, groups FROM canvas_versions WHERE id = $1 AND project_id = $2
`

type GetCanvasVersionRow struct {
	Nodes  []byte `json:"nodes"`
	Edges  []byte `json:"edges"`
	Groups []byte `json:"groups"`
}

func (q *Queries) GetCanvasVersion(ctx context.Context, id, projectID pgtype.UUID) (GetCanvasVersionRow, error) {
	row := q.db.QueryRow(ctx, getCanvasVersion, id, projectID)
	var i GetCanvasVersionRow
	err := row.Scan(&i.Nodes, &i.Edges, &i.Groups)
	return i, err
}

const pruneCanvasVersions = `-- name: PruneCanvasVersions :exec
DELETE FROM canvas_versions
WHERE project_id = $1
  AND id NOT IN (
    SELECT id FROM canvas_versions WHERE project_id = $1
    ORDER BY (id = $3) DESC, created_at DESC, id DESC LIMIT $2
  )
`

func (q *Queries) PruneCanvasVersions(ctx context.Context, projectID pgtype.UUID, keep int32, preserve pgtype.UUID) error {
	_, err := q.db.Exec(ctx, pruneCanvasVersions, projectID, keep, preserve)
	return err
}
