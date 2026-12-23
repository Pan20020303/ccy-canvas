-- name: LockVersionProject :one
SELECT owner_id, is_collaborative FROM projects WHERE id = $1 FOR NO KEY UPDATE;

-- name: LockVersionMember :one
SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 FOR SHARE;

-- name: BackupCanvasVersion :one
-- Lock and copy only the expected revision, without round-tripping the canvas.
WITH snapshot AS (
    SELECT nodes, edges, groups, version FROM canvas_snapshots WHERE project_id = $1 FOR UPDATE
)
INSERT INTO canvas_versions (project_id, nodes, edges, groups, label, created_by, created_at)
SELECT $1, COALESCE(s.nodes, '[]'), COALESCE(s.edges, '[]'), COALESCE(s.groups, '[]'), $2, $3, clock_timestamp()
FROM (VALUES (1)) AS seed(n) LEFT JOIN snapshot s ON TRUE
WHERE COALESCE(s.version, 0) = $4::integer
RETURNING id;

-- name: ListCanvasVersions :many
-- 版本列表(不含 nodes/edges 以减负),含创建者名。
SELECT v.id, v.label, v.created_by, v.created_at, COALESCE(u.name, '') AS author_name
FROM canvas_versions v
LEFT JOIN users u ON u.id = v.created_by
WHERE v.project_id = $1
ORDER BY v.created_at DESC
LIMIT 100;

-- name: GetCanvasVersion :one
SELECT nodes, edges, groups FROM canvas_versions WHERE id = $1 AND project_id = $2;

-- name: PruneCanvasVersions :exec
-- 只保留某项目最新 N 个版本,防 jsonb 无限增长。
DELETE FROM canvas_versions
WHERE project_id = $1
  AND id NOT IN (
    SELECT id FROM canvas_versions WHERE project_id = $1
    ORDER BY (id = $3) DESC, created_at DESC, id DESC LIMIT $2
  );
