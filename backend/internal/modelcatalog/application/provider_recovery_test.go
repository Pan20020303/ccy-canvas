package application

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"ccy-canvas/backend/internal/modelcatalog/domain"
)

type interruptedProviderRepo struct {
	recordingTaskRepo
	interrupt context.CancelFunc
}

func TestStaleGenerationEventKeepsOriginalProject(t *testing.T) {
	repo := &midjourneyReaperRepo{rows: []domain.StaleGeneration{
		{ID: "job", UserID: "user", ProjectID: "canvas-a", NodeID: "shared", ServiceType: "image", Status: "running", CreatedAt: time.Now().Add(-48 * time.Hour)},
	}}
	bus := NewTaskEventBus()
	sub, unsubscribe := bus.Subscribe("user")
	defer unsubscribe()
	n, err := (&Service{repo: repo, eventBus: bus}).ReapStaleGenerations(context.Background())
	if err != nil || n != 1 {
		t.Fatalf("reaped %d err=%v", n, err)
	}
	select {
	case ev := <-sub.Events():
		if ev.TaskID != "job" || ev.ProjectID != "canvas-a" || ev.NodeID != "shared" || ev.Status != "error" {
			t.Fatalf("incorrect event scope: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("missing stale generation event")
	}
}

func (r *interruptedProviderRepo) SetGenerationLogUpstreamTask(ctx context.Context, logID, providerID, taskID string) error {
	if err := r.recordingTaskRepo.SetGenerationLogUpstreamTask(ctx, logID, providerID, taskID); err != nil {
		return err
	}
	r.interrupt() // Accepted and checkpointed; the original poll cannot run.
	return nil
}

func TestAcceptedVideoRedeliveryNeverSubmitsTwice(t *testing.T) {
	fastVideoPoll(t)
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	var creates, polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == hopBaseVideoSubmitPath:
			creates.Add(1)
			w.WriteHeader(http.StatusAccepted)
			fmt.Fprint(w, `{"id":"mmt-1","status":"queued"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/v1/video/tasks/mmt-1":
			polls.Add(1)
			fmt.Fprint(w, `{"id":"mmt-1","status":"completed","outputs":["https://media.example.test/h3.mp4"]}`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	ctx, interrupt := context.WithCancel(context.Background())
	defer interrupt()
	repo := &interruptedProviderRepo{interrupt: interrupt}
	channel := candidateChannel{cfg: &domain.ProviderConfig{ID: "p", Vendor: "HopBase"}, baseURL: server.URL, apiKey: "test"}
	req := GenerateRequest{ServiceType: "video", Model: "MiniMax-H3", Prompt: "云海", GenerationLogID: "log"}
	if _, err := (&Service{repo: repo}).dispatchToVendor(ctx, channel, req); err == nil || repo.taskID != "mmt-1" || repo.providerID != "p" {
		t.Fatalf("expected interrupted poll after checkpoint, err=%v task=%q provider=%q", err, repo.taskID, repo.providerID)
	}
	req.UpstreamTaskID, req.UpstreamProviderID, req.ProviderConfigID = repo.taskID, repo.providerID, repo.providerID
	req.ReferenceImages = []string{"/uploads/already-expired.png"}
	out, err := (&Service{}).dispatchToVendor(context.Background(), channel, req)
	if err != nil || out == nil || out.Content != "https://media.example.test/h3.mp4" || creates.Load() != 1 || polls.Load() != 1 {
		t.Fatalf("recovery=%v err=%v creates=%d polls=%d", out, err, creates.Load(), polls.Load())
	}
}

func TestResumeUsesOriginalProviderQuery(t *testing.T) {
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	fastVideoPoll(t)
	fastHopBaseWanPoll(t)
	const wanDone = `{"output":{"task_status":"SUCCEEDED","video_url":"https://cdn.example.com/out.mp4"}}`
	for _, tc := range []struct {
		name, model, path, response string
		pc                          *domain.ProviderConfig
	}{
		{"wan", "wan3.0-video", "/api/v1/tasks/job", wanDone, &domain.ProviderConfig{ID: "wan", Vendor: "HopBase"}},
		{"dashscope", "wan2.7", "/tasks/job", wanDone, &domain.ProviderConfig{ID: "ds", APISpec: "dashscope"}},
		{"ark", "seedance", "/contents/generations/tasks/job", `{"status":"succeeded","content":{"video_url":"https://cdn.example.com/out.mp4"}}`, &domain.ProviderConfig{ID: "ark", APISpec: "ark"}},
		{"visionular", "visionular-genopt-1080p", "/vodencoding/v1/query_task", `{"code":0,"data":{"task_id":"job","status":"succeeded","output":"https://cdn.example.com/out.mp4","code":0}}`, visionularTestConfig()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodGet || r.URL.Path != tc.path {
					t.Errorf("unexpected %s %s", r.Method, r.URL)
				}
				if tc.name == "visionular" {
					user, pass, ok := r.BasicAuth()
					if !ok || user != "test-access" || pass != "test-secret" || r.URL.Query().Get("task_id") != "job" {
						t.Error("incorrect credentials or task ID")
					}
				}
				fmt.Fprint(w, tc.response)
			}))
			defer server.Close()
			channel := candidateChannel{cfg: tc.pc, baseURL: server.URL, apiKey: "test-access:test-secret"}
			req := GenerateRequest{ServiceType: "video", Model: tc.model, UpstreamTaskID: "job", UpstreamProviderID: tc.pc.ID, ProviderConfigID: tc.pc.ID}
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			svc := &Service{}
			out, err := svc.dispatchToVendor(ctx, channel, req)
			if err != nil || out == nil || out.Content != "https://cdn.example.com/out.mp4" || calls.Load() != 1 {
				t.Fatalf("result=%v err=%v calls=%d", out, err, calls.Load())
			}
			req.UpstreamProviderID = "another"
			if _, err := svc.dispatchToVendor(ctx, channel, req); err == nil || calls.Load() != 1 {
				t.Fatal("changed channel allowed to dispatch original task")
			}
		})
	}
}
