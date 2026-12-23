package tasks

import (
	"context"
	"errors"
	"fmt"
	"testing"

	modelapp "ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/shared/apperror"
)

func TestMidjourneyRedeliveryRequiresDurableCheckpoint(t *testing.T) {
	for _, status := range []string{"running", "retrying"} {
		for _, checkpoint := range []string{"", "{\"_upstream_task_id\":\"kt-1\"}", "{\"_upstream_task_id\":\"kt-1\",\"_upstream_provider_id\":\"provider-1\"}"} {
			req := modelapp.GenerateRequest{ServiceType: "image", Model: "midjourney-v8-2"}
			started := restoreProviderCheckpoint(&req, []byte(checkpoint))
			err := validateMediaRedelivery(req, status, started)
			complete := req.UpstreamTaskID != "" && req.UpstreamProviderID != ""
			if (err == nil) != complete {
				t.Fatalf("status=%s checkpoint=%s err=%v", status, checkpoint, err)
			}
			if complete && req.ProviderConfigID != "provider-1" {
				t.Fatal("recovery not bound to original provider")
			}
		}
	}
	for _, req := range []modelapp.GenerateRequest{
		{ServiceType: "image", Model: "midjourney-v8-2"},
		{ServiceType: "image", Model: "gpt-image-2"},
	} {
		if err := validateMediaRedelivery(req, "queued", false); err != nil {
			t.Fatal("fresh queued task blocked", err)
		}
	}
	for _, kind := range []string{"image", "audio", "video", "text"} {
		err := validateMediaRedelivery(modelapp.GenerateRequest{ServiceType: kind, Model: "model"}, "running", false)
		if (err == nil) != (kind == "text") {
			t.Fatalf("unexpected redelivery decision for %s: %v", kind, err)
		}
	}
}

func TestMidjourneyRetriesPersistenceButNeverReplaysFailedSubmit(t *testing.T) {
	fresh := modelapp.GenerateRequest{ServiceType: "image", Model: "midjourney-v8-2"}
	resumed := fresh
	resumed.UpstreamTaskID, resumed.UpstreamProviderID = "kt-existing", "provider"
	if !shouldResumeMidjourneyAfterFailure(fresh, fmt.Errorf("result: %w", modelapp.ErrMidjourneyResultPersistence)) {
		t.Fatal("completed task persistence failure was discarded")
	}
	if shouldResumeMidjourneyAfterFailure(fresh, errors.New("connection reset")) {
		t.Fatal("ambiguous initial POST could be automatically replayed")
	}
	if !shouldResumeMidjourneyAfterFailure(resumed, errors.New("database unavailable")) {
		t.Fatal("read-only recovery may retry temporary DB failure")
	}
	for _, err := range []error{nil, context.DeadlineExceeded, apperror.New(apperror.CodeInvalidInput, "bad model")} {
		if shouldResumeMidjourneyAfterFailure(resumed, err) {
			t.Fatalf("unexpected recovery retry: %v", err)
		}
	}
	if shouldResumeMidjourneyAfterFailure(modelapp.GenerateRequest{ServiceType: "image", Model: "other"}, modelapp.ErrMidjourneyResultPersistence) {
		t.Fatal("changed unrelated image retry policy")
	}
}
