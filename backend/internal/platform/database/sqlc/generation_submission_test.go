package sqlc

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestGenerationSubmissionDatabase(t *testing.T) {
	q, pool := runtimeTestDB(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
CREATE TABLE generation_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, node_id text,
    service_type text, model text, prompt text, status text, result_url text,
    error_msg text, duration_ms int, cost numeric DEFAULT 0, created_at timestamptz DEFAULT now(),
    request_id uuid, request_payload jsonb
);
CREATE UNIQUE INDEX generation_request_key ON generation_logs(request_id) WHERE request_id IS NOT NULL;
CREATE TABLE generation_request_aliases(request_id uuid PRIMARY KEY,generation_id uuid NOT NULL);`)
	if err != nil {
		t.Fatal(err)
	}
	input := GenerationSubmission{
		GetInflightGenerationLogByNodeParams: GetInflightGenerationLogByNodeParams{
			UserID: runtimeUUID(), ProjectID: "canvas-a", NodeID: "same-node",
			ServiceType: "video", Model: "model", Prompt: "prompt", InputKey: "same-input",
		},
		RequestID: runtimeUUID(),
	}
	payload := []byte(`{"project_id":"canvas-a"}`)
	type outcome struct {
		id      pgtype.UUID
		req     pgtype.UUID
		created bool
		err     error
	}
	const workers = 8
	results := make(chan outcome, workers)
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		in := input
		in.RequestID = runtimeUUID()
		go func() {
			<-start
			id, created, err := q.CreateGenerationOnce(ctx, in, payload, true, GenerationCharge{})
			results <- outcome{id, in.RequestID, created, err}
		}()
	}
	close(start)
	created := 0
	var id pgtype.UUID
	for i := 0; i < workers; i++ {
		r := <-results
		if r.err != nil || !r.id.Valid || (id.Valid && id != r.id) {
			t.Errorf("concurrent submission returned inconsistent task: %+v expected %v", r, id)
		}
		id = r.id
		if r.created {
			created++
			input.RequestID = r.req
		}
	}
	if created != 1 {
		t.Fatalf("created %d tasks for the same inputs", created)
	}
	if old, err := q.FindGenerationReplay(ctx, input); err != nil || old != id {
		t.Fatalf("replay %v %v", old, err)
	}
	for _, change := range []func(*GenerationSubmission){
		func(in *GenerationSubmission) { in.UserID = runtimeUUID() },
		func(in *GenerationSubmission) { in.ProjectID = "canvas-b" },
		func(in *GenerationSubmission) { in.InputKey = "other" },
	} {
		conflict := input
		change(&conflict)
		if found, err := q.FindGenerationReplay(ctx, conflict); !errors.Is(err, ErrGenerationRequestConflict) || found.Valid {
			t.Fatalf("request ID collision leaked a task: %v err=%v", found, err)
		}
	}
	if ok, err := q.ClaimGenerationExecution(ctx, id, false); err != nil || !ok {
		t.Fatalf("fresh claim failed: %v", err)
	}
	if ok, err := q.ClaimGenerationExecution(ctx, id, false); err != nil || ok {
		t.Fatalf("duplicate claim: %v %v", ok, err)
	}
	if err := q.SetGenerationLogUpstreamTask(ctx, id, "provider", "job"); err != nil {
		t.Fatal(err)
	}
	if ok, err := q.ClaimGenerationExecution(ctx, id, true); err != nil || !ok {
		t.Fatalf("resume failed: %v", err)
	}
	var intact bool
	err = pool.QueryRow(ctx, `SELECT request_payload->>'_upstream_task_id'='job'
AND request_payload #>> '{_upstream_task,task_id}'='job'
AND request_payload->>'_upstream_provider_id'='provider'
AND request_payload #>> '{_upstream_task,provider_config_id}'='provider'
AND request_payload->>'CreditCost'='0' AND request_payload->>'project_id'='canvas-a'
FROM generation_logs WHERE id=$1`, id).Scan(&intact)
	if err != nil || !intact {
		t.Fatalf("checkpoint/billing/project fields damaged: %v", err)
	}
	copyInput := input
	copyInput.RequestID, copyInput.ProjectID = runtimeUUID(), "canvas-b"
	// Even a reused fingerprint must never match a different project.
	copyID, inserted, err := q.CreateGenerationOnce(ctx, copyInput, []byte(`{"project_id":"canvas-b"}`), false, GenerationCharge{})
	if err != nil || !inserted || copyID == id {
		t.Fatalf("clone inherited original task: %v (created=%v) err=%v", copyID, inserted, err)
	}
	for projectID, want := range map[string]pgtype.UUID{"canvas-a": id, "canvas-b": copyID, "": {}} {
		rows, err := q.GetLatestGenerationLogsForUserNodes(ctx, GetLatestGenerationLogsForUserNodesParams{UserID: input.UserID, NodeIDs: []string{input.NodeID}, ProjectID: projectID})
		if err != nil || (!want.Valid && len(rows) != 0) || (want.Valid && (len(rows) != 1 || rows[0].ID != want)) {
			t.Fatalf("project %q rows=%v err=%v", projectID, rows, err)
		}
	}
	changed := input
	changed.RequestID, changed.InputKey = runtimeUUID(), "different-resolution"
	if changedID, inserted, err := q.CreateGenerationOnce(ctx, changed, payload, true, GenerationCharge{}); err != nil || !inserted || changedID == id {
		t.Fatalf("changed input inherited original task: %v (created=%v) err=%v", changedID, inserted, err)
	}
	if _, err := pool.Exec(ctx, "UPDATE generation_logs SET status='success' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	if old, err := q.FindGenerationReplay(ctx, input); err != nil || old != id {
		t.Fatalf("completed request ID not idempotent: %v %v", old, err)
	}
	input.RequestID = runtimeUUID()
	if old, err := q.FindGenerationReplay(ctx, input); err != nil || old.Valid {
		t.Fatalf("new request could not reroll completed job: %v %v", old, err)
	}
}
