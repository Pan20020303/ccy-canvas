-- Additive, no rewrite of historical balances. A task reservation uses the
-- generation log ID. A stream has its own ID and a bounded settlement window.
CREATE TABLE IF NOT EXISTS generation_credit_reservations (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    project_id uuid,
    scope text NOT NULL CHECK (scope IN ('personal','project')),
    amount integer NOT NULL CHECK (amount > 0),
    status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','charged','refunded','review')),
    stream_deadline timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    settled_at timestamptz,
    CHECK (scope <> 'project' OR project_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS generation_credit_open_idx
    ON generation_credit_reservations (created_at) WHERE status = 'reserved';
CREATE INDEX IF NOT EXISTS generation_credit_project_pending_idx
    ON generation_credit_reservations (project_id) WHERE scope='project' AND status IN ('reserved','review');

-- Multiple clicks can coalesce onto one in-flight generation. Retain their
-- request IDs too, so a delayed retry after completion cannot create a new bill.
CREATE TABLE IF NOT EXISTS generation_request_aliases (
    request_id uuid PRIMARY KEY,
    generation_id uuid NOT NULL REFERENCES generation_logs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS generation_request_alias_log_idx ON generation_request_aliases(generation_id);

-- Personal ledgers already expose generation_job_id. A nullable reference
-- keeps older releases and non-generation transfers compatible.
ALTER TABLE project_credit_ledger_entries ADD COLUMN IF NOT EXISTS generation_job_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS credit_generation_direction_idx
    ON credit_ledger_entries (generation_job_id,type)
    WHERE generation_job_id IS NOT NULL AND type IN ('reserve','refund');
CREATE UNIQUE INDEX IF NOT EXISTS project_credit_generation_direction_idx
    ON project_credit_ledger_entries (generation_job_id,type)
    WHERE generation_job_id IS NOT NULL AND type IN ('reserve','refund');
