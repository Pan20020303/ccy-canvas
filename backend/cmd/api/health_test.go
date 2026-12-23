package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"ccy-canvas/backend/internal/modelcatalog/application"
	"github.com/jackc/pgx/v5"
)

func TestReadinessReflectsDatabaseAvailability(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want int
	}{
		{"connected", nil, http.StatusOK},
		{"disconnected", errors.New("private connection details"), http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			readinessHandler(func(ctx context.Context) error {
				if _, ok := ctx.Deadline(); !ok {
					t.Fatal("readiness requires a bounded database probe")
				}
				return tc.err
			})(response, httptest.NewRequest(http.MethodGet, "/api/health", nil))
			if response.Code != tc.want || !strings.Contains(response.Body.String(), `"version":"dev"`) {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			if strings.Contains(response.Body.String(), "private connection") {
				t.Fatal("database credentials/details leaked")
			}
		})
	}
}

func TestQueueAlertIsIndependentOfReadiness(t *testing.T) {
	for _, tc := range []struct {
		name     string
		enabled  bool
		probeErr error
		stats    queueHealth
		status   string
		code     int
	}{
		{"inline", false, nil, queueHealth{}, "disabled", 200},
		{"redis-down", true, errors.New("secret connection details"), queueHealth{}, "unavailable", 503},
		{"rate-below-threshold", true, nil, queueHealth{Attempts: 21, Failures: 1}, "ok", 200},
		{"rate", true, nil, queueHealth{Attempts: 20, Failures: 1}, "degraded", 503},
		{"oldest", true, nil, queueHealth{OldestQueued: 600}, "degraded", 503},
		{"transfer", true, nil, queueHealth{LateTransfers: 1}, "degraded", 503},
		{"recovered", true, nil, queueHealth{}, "ok", 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			ping := func(ctx context.Context) error {
				if _, ok := ctx.Deadline(); !ok || !tc.enabled {
					t.Fatal("unexpected Redis probe")
				}
				return tc.probeErr
			}
			measure := func(ctx context.Context, h *queueHealth) error {
				h.Attempts, h.Failures = tc.stats.Attempts, tc.stats.Failures
				h.OldestQueued, h.LateTransfers = tc.stats.OldestQueued, tc.stats.LateTransfers
				return nil
			}
			queueHealthHandler(tc.enabled, ping, measure)(response, httptest.NewRequest(http.MethodGet, "/api/health/queue", nil))
			var body struct{ Data queueHealth }
			if json.Unmarshal(response.Body.Bytes(), &body) != nil || response.Code != tc.code || body.Data.Status != tc.status || strings.Contains(response.Body.String(), "secret") {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			if tc.stats.Attempts > 0 && body.Data.FailureRate != float64(tc.stats.Failures)/float64(tc.stats.Attempts) {
				t.Fatal("wrong failure rate")
			}
			w := httptest.NewRecorder()
			readinessHandler(func(context.Context) error { return nil })(w, httptest.NewRequest("GET", "/api/health", nil))
			if w.Code != http.StatusOK {
				t.Fatal("queue outage must not stop canvas reads")
			}
		})
	}
}

func TestGenerationQueueMetrics(t *testing.T) {
	dsn := os.Getenv("CCY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires disposable PostgreSQL")
	}
	ctx := t.Context()
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(context.Background())
	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	_, err = tx.Exec(ctx, `CREATE TEMP TABLE generation_logs(status text,error_msg text,asynq_task_id text,asset_status text,created_at timestamptz,asset_persisting_since timestamptz,asset_last_attempt_at timestamptz) ON COMMIT DROP`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO generation_logs (status,error_msg,asynq_task_id,asset_status,created_at) VALUES
	   ('queued','','1','',now()-interval '15 minutes'),
	   ('running','','2','',now()-interval '18 minutes'),
	   ('error',$1,'','',now()-interval '5 minutes'),
	   ('error','other failure','','',now()-interval '5 minutes'),
	   ('error',$1,'','',now()-interval '31 minutes'),
	   ('success','','4','ready',now()-interval '2 hours')`, application.GenerationEnqueueFailure)
	if err != nil {
		t.Fatal(err)
	}
	check := func(attempts, failures, oldest, overdue int64) {
		var h queueHealth
		if err := tx.QueryRow(ctx, queueMetricsSQL, application.GenerationEnqueueFailure).Scan(&h.Attempts, &h.Failures, &h.OldestQueued, &h.LateTransfers); err != nil {
			t.Fatal(err)
		}
		if h.Attempts != attempts || h.Failures != failures || h.OldestQueued != oldest || h.LateTransfers != overdue {
			t.Fatalf("unexpected backlog %+v", h)
		}
	}
	// A long-running generation only just entered transfer.
	if _, err = tx.Exec(ctx, `INSERT INTO generation_logs VALUES ('persisting','','3','persisting',now()-interval '31 minutes',now(),now())`); err != nil {
		t.Fatal(err)
	}
	check(3, 1, 900, 0)
	// Even a fresh retry must leave a stalled transfer visible.
	if _, err = tx.Exec(ctx, `UPDATE generation_logs SET asset_persisting_since=now()-interval '31 minutes' WHERE status='persisting'`); err != nil {
		t.Fatal(err)
	}
	check(3, 1, 900, 1)
	if _, err = tx.Exec(ctx, "UPDATE generation_logs SET status='success' WHERE status IN ('queued','persisting')"); err != nil {
		t.Fatal(err)
	}
	check(3, 1, 0, 0)
}
