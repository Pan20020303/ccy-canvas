package main

import (
	"context"
	"net/http"
	"sync"
	"time"

	"ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/shared/httpx"
	"github.com/jackc/pgx/v5/pgxpool"
)

var buildCommit = "dev"

func readinessHandler(ping func(context.Context) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if err := ping(ctx); err != nil {
			httpx.WriteJSON(w, r, http.StatusServiceUnavailable, map[string]string{"status": "unavailable", "version": buildCommit})
			return
		}
		httpx.WriteJSON(w, r, http.StatusOK, map[string]string{"status": "ok", "version": buildCommit, "queue_probe": "v1"})
	}
}

// Queue alerts must not remove a replica from canvas read traffic or trigger
// a release rollback when a shared Redis instance goes down.
type queueHealth struct {
	Status        string  `json:"status"`
	Redis         string  `json:"redis"`
	Attempts      int64   `json:"enqueue_attempts_30m"`
	Failures      int64   `json:"enqueue_failures_30m"`
	FailureRate   float64 `json:"enqueue_failure_rate_30m"`
	OldestQueued  int64   `json:"oldest_queued_seconds"`
	LateTransfers int64   `json:"overdue_transfers"`
}

const queueMetricsSQL = `
SELECT count(*),
       count(*) FILTER (WHERE status = 'error' AND error_msg = $1),
       (SELECT GREATEST(0,EXTRACT(EPOCH FROM now() - min(created_at)))::bigint
          FROM generation_logs WHERE status='queued'),
       (SELECT count(*) FROM generation_logs WHERE status='persisting'
          AND asset_status='persisting' AND COALESCE(asset_persisting_since, asset_last_attempt_at) < now() - interval '30 minutes')
FROM generation_logs WHERE created_at >= now() - interval '30 minutes'
  AND (asynq_task_id <> '' OR (status='error' AND error_msg=$1))`

func queueDiagnostics(pool *pgxpool.Pool) func(context.Context, *queueHealth) error {
	return func(ctx context.Context, h *queueHealth) error {
		return pool.QueryRow(ctx, queueMetricsSQL, application.GenerationEnqueueFailure).
			Scan(&h.Attempts, &h.Failures, &h.OldestQueued, &h.LateTransfers)
	}
}

func queueHealthHandler(enabled bool, ping func(context.Context) error, measure func(context.Context, *queueHealth) error) http.HandlerFunc {
	var mu sync.Mutex
	var result queueHealth
	var refresh time.Time
	probe := func(ctx context.Context) queueHealth {
		if !enabled {
			return queueHealth{Status: "disabled", Redis: "disabled"}
		}
		mu.Lock()
		defer mu.Unlock()
		if time.Now().Before(refresh) {
			return result
		}
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		h := queueHealth{Status: "ok", Redis: "ok"}
		if err := ping(ctx); err != nil {
			h.Redis = "unavailable"
			h.Status = "unavailable"
		}
		if err := measure(ctx, &h); err != nil {
			h.Status = "unavailable"
		}
		if h.Attempts > 0 {
			h.FailureRate = float64(h.Failures) / float64(h.Attempts)
		}
		if h.Status == "ok" && (h.FailureRate >= 0.05 || h.OldestQueued >= 600 || h.LateTransfers > 0) {
			h.Status = "degraded"
		}
		result = h
		refresh = time.Now().Add(5 * time.Second)
		return h
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		h := probe(r.Context())
		code := http.StatusOK
		if h.Status == "unavailable" || h.Status == "degraded" {
			code = http.StatusServiceUnavailable
		}
		httpx.WriteJSON(w, r, code, h)
	}
}
