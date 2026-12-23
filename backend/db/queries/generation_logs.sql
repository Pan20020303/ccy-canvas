-- name: InsertGenerationLog :one
INSERT INTO generation_logs (user_id, node_id, service_type, model, prompt, status, result_url, error_msg, duration_ms)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
RETURNING id, user_id, node_id, service_type, model, prompt, status, result_url, error_msg, duration_ms, cost, created_at;

-- name: UpdateGenerationLogResult :exec
UPDATE generation_logs
SET status = $2,
    result_url = $3,
    error_msg = $4,
    duration_ms = $5,
    cache_hit = $6
WHERE id = $1 AND status IN ('pending','queued','running','retrying');

-- name: ListGenerationLogs :many
SELECT id, user_id, node_id, service_type, model, prompt, status, result_url, error_msg, duration_ms, cost, created_at
FROM generation_logs
ORDER BY created_at DESC
LIMIT $1 OFFSET $2;

-- name: ListGenerationLogsWithUser :many
SELECT g.id, g.user_id, g.node_id, g.service_type, g.model, g.prompt, g.status, g.result_url, g.error_msg, g.duration_ms, g.cost, g.created_at,
       COALESCE(u.email, '') AS user_email,
       COALESCE(u.name, '')  AS user_name
FROM generation_logs g
LEFT JOIN users u ON u.id = g.user_id
WHERE ($1::text = '' OR g.status = $1)
  AND ($2::text = '' OR COALESCE(u.name, '') ILIKE '%' || $2 || '%' OR COALESCE(u.email, '') ILIKE '%' || $2 || '%')
  AND ($3::text = '' OR g.model ILIKE '%' || $3 || '%')
ORDER BY g.created_at DESC
LIMIT $4 OFFSET $5;

-- name: CountGenerationLogs :one
SELECT count(*)::int AS total FROM generation_logs;

-- name: CountGenerationLogsWithFilter :one
SELECT count(*)::int AS total
FROM generation_logs g
LEFT JOIN users u ON u.id = g.user_id
WHERE ($1::text = '' OR g.status = $1)
  AND ($2::text = '' OR COALESCE(u.name, '') ILIKE '%' || $2 || '%' OR COALESCE(u.email, '') ILIKE '%' || $2 || '%')
  AND ($3::text = '' OR g.model ILIKE '%' || $3 || '%');

-- name: CountGenerationsToday :one
SELECT count(*)::int AS total,
       count(*) FILTER (WHERE status = 'success')::int AS success,
       count(*) FILTER (WHERE status = 'error')::int AS errors
FROM generation_logs
WHERE created_at >= CURRENT_DATE;

-- name: GetGenerationLogByIDForUser :one
-- Lookup a specific generation log by ID, scoped to the requesting user
-- so a malicious client can't poll someone else's task state.
SELECT id, user_id, node_id, service_type, model, prompt, status, result_url, error_msg, duration_ms, cost, created_at
FROM generation_logs
WHERE id = $1 AND user_id = $2;

-- name: GetLatestGenerationLogsForUserNodes :many
-- Clones can share node IDs. Unscoped callers may recover only unscoped jobs.
SELECT DISTINCT ON (node_id)
       id, user_id, node_id, service_type, model, prompt, status, result_url, error_msg, duration_ms, cost, created_at
FROM generation_logs
WHERE user_id = $1
  AND node_id = ANY($2::text[])
  AND COALESCE(request_payload->>'project_id', request_payload->>'ProjectID', '') = $3::text
ORDER BY node_id, created_at DESC;

-- name: GetInflightGenerationLogByNode :one
-- Match the complete generation input, including provider and references.
SELECT id
FROM generation_logs
WHERE user_id = $1
  AND node_id = $2
  AND service_type = $3
  AND model = $4
  AND prompt = $5
  AND COALESCE(request_payload->>'project_id', request_payload->>'ProjectID', '') = $6::text
  AND request_payload->>'_generation_input_key' = $7::text
  AND status IN ('pending', 'queued', 'running', 'retrying')
ORDER BY created_at DESC
LIMIT 1;
