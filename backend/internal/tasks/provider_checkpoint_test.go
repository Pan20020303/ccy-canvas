package tasks

import (
	"encoding/json"
	"testing"

	modelapp "ccy-canvas/backend/internal/modelcatalog/application"
)

func TestProviderCheckpointIsRestoredOnlyFromDatabase(t *testing.T) {
	payload := []byte(`{"UpstreamTaskID":"forged","UpstreamProviderID":"forged","_upstream_task_id":"vt_saved","_upstream_provider_id":"saved-provider"}`)
	var req modelapp.GenerateRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		t.Fatal(err)
	}
	if req.UpstreamTaskID != "" || req.UpstreamProviderID != "" {
		t.Fatal("HTTP JSON can inject recovery fields")
	}
	restoreProviderCheckpoint(&req, payload)
	if req.UpstreamTaskID != "vt_saved" || req.UpstreamProviderID != "saved-provider" || req.ProviderConfigID != "saved-provider" {
		t.Fatalf("checkpoint not restored: %q %q", req.UpstreamTaskID, req.UpstreamProviderID)
	}
}

func TestIncompleteProviderCheckpointDoesNotTriggerRecovery(t *testing.T) {
	var req modelapp.GenerateRequest
	restoreProviderCheckpoint(&req, []byte(`{"_upstream_task_id":"vt_saved"}`))
	if req.UpstreamTaskID != "" {
		t.Fatal("unbound task accepted")
	}
}

func TestProviderCheckpointCompatibility(t *testing.T) {
	for _, tc := range []struct {
		name, payload string
		valid         bool
	}{
		{"nested", `{"_upstream_task":{"task_id":"job","provider_config_id":"p"}}`, true},
		{"flat", `{"_upstream_task_id":"job","_upstream_provider_id":"p"}`, true},
		{"mirrored", `{"_upstream_task":{"task_id":"job","provider_config_id":"p"},"_upstream_task_id":"job","_upstream_provider_id":"p"}`, true},
		{"conflicting tasks", `{"_upstream_task":{"task_id":"job","provider_config_id":"p"},"_upstream_task_id":"other","_upstream_provider_id":"p"}`, false},
		{"different provider", `{"ProviderConfigID":"other","_upstream_task":{"task_id":"job","provider_config_id":"p"}}`, false},
		{"partial records", `{"_upstream_task":{"task_id":"job"},"_upstream_provider_id":"p"}`, false},
		{"internal properties", `{"UpstreamTaskID":"job","UpstreamProviderID":"p"}`, false},
		{"blank", `{"_upstream_task":{"task_id":" ","provider_config_id":"p"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := modelapp.GenerateRequest{ServiceType: "video", Model: "MiniMax-H3"}
			if err := json.Unmarshal([]byte(tc.payload), &req); err != nil {
				t.Fatal(err)
			}
			started := restoreProviderCheckpoint(&req, []byte(tc.payload))
			for _, status := range []string{"running", "retrying"} {
				if err := validateMediaRedelivery(req, status, started); (err == nil) != tc.valid {
					t.Fatalf("%s: %v", status, err)
				}
			}
			if tc.valid && (req.ProviderConfigID != "p" || req.UpstreamProviderID != "p" || req.UpstreamTaskID != "job") {
				t.Fatal("original task/channel was not pinned")
			}
		})
	}
}

func TestRequeuedTaskWithEvidenceOfExecutionCannotSubmitAgain(t *testing.T) {
	for _, payload := range []string{
		`{"_execution_started_at":"2026-10-10","ProjectID":"canvas-a"}`,
		`{"_upstream_task_id":"lost-provider","ProjectID":"canvas-a"}`,
	} {
		req := modelapp.GenerateRequest{ServiceType: "video"}
		started := restoreProviderCheckpoint(&req, []byte(payload))
		if validateMediaRedelivery(req, "queued", started) == nil || req.ProjectID != "canvas-a" {
			t.Fatal("lost project or accepted a previously started job as fresh")
		}
	}
}
