// Package stagetiming keeps a bounded, process-local view of recent latency.
// Only fixed stage identifiers, timestamps, durations and outcomes are stored.
package stagetiming

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"
)

const (
	maxSamples = 512
	window     = 30 * time.Minute
)

// ErrFallback identifies an operation that used a fallback instead of
// completing the measured path. Its duration is excluded from percentiles.
var ErrFallback = errors.New("stage fell back")

var (
	serverStages  = []string{"queue_wait", "model_generation", "asset_stage", "asset_upload"}
	browserStages = []string{"canvas_fetch", "image_preview", "video_first_frame", "original_fetch", "download_link", "zip_pack"}
	process       = newRecorder(time.Now)
)

type outcome uint8

const (
	ok outcome = iota
	failed
	cancelled
	fallback
)

type sample struct {
	at     time.Time
	ms     int64
	result outcome
}

type ring struct {
	next   int
	values [maxSamples]sample
}

func (r *ring) add(s sample) {
	r.values[r.next] = s
	r.next = (r.next + 1) % maxSamples
}

type recorder struct {
	mu      sync.Mutex
	now     func() time.Time
	server  map[string]*ring
	browser map[string]*ring
}

func newRecorder(now func() time.Time) *recorder {
	r := &recorder{now: now, server: make(map[string]*ring), browser: make(map[string]*ring)}
	for _, stage := range serverStages {
		r.server[stage] = &ring{}
	}
	for _, stage := range browserStages {
		r.browser[stage] = &ring{}
	}
	return r
}

// Observe records a completed server operation. Wrapped cancellations and
// fallbacks keep their own counts. Deadlines are failures, not user cancels.
func Observe(stage string, elapsed time.Duration, err error) {
	process.observe(stage, elapsed, err)
}

func (r *recorder) observe(stage string, elapsed time.Duration, err error) {
	bucket := r.server[stage]
	if bucket == nil || elapsed < 0 {
		return
	}
	result := ok
	switch {
	case errors.Is(err, context.Canceled):
		result = cancelled
	case errors.Is(err, ErrFallback):
		result = fallback
	case err != nil:
		result = failed
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	bucket.add(sample{at: r.now(), ms: elapsed.Milliseconds(), result: result})
}

type BrowserSample struct {
	Stage      string `json:"stage" maxLength:"32"`
	DurationMS int64  `json:"duration_ms" minimum:"0" maximum:"3600000"`
	Outcome    string `json:"outcome" maxLength:"16"`
}

// RecordBrowser validates the entire batch before mutation. A browser cannot
// choose a server bucket, inject a timestamp, or create a new stage.
func RecordBrowser(batch []BrowserSample) bool {
	return process.recordBrowser(batch)
}

func (r *recorder) recordBrowser(batch []BrowserSample) bool {
	if len(batch) < 1 || len(batch) > 32 {
		return false
	}
	var results [32]outcome
	for i, s := range batch {
		if r.browser[s.Stage] == nil || s.DurationMS < 0 || s.DurationMS > time.Hour.Milliseconds() {
			return false
		}
		switch s.Outcome {
		case "ok":
			results[i] = ok
		case "failed":
			results[i] = failed
		case "cancelled":
			results[i] = cancelled
		case "fallback":
			results[i] = fallback
		default:
			return false
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for i, s := range batch {
		r.browser[s.Stage].add(sample{at: now, ms: s.DurationMS, result: results[i]})
	}
	return true
}

type Summary struct {
	Stage     string `json:"stage"`
	OK        int    `json:"ok"`
	Failed    int    `json:"failed"`
	Cancelled int    `json:"cancelled"`
	Fallback  int    `json:"fallback"`
	P50MS     *int64 `json:"p50_ms"`
	P95MS     *int64 `json:"p95_ms"`
}

type Report struct {
	WindowMinutes int       `json:"window_minutes"`
	MaxSamples    int       `json:"max_samples"`
	Server        []Summary `json:"server"`
	Browser       []Summary `json:"browser"`
}

func Snapshot() Report {
	return process.snapshot()
}

func (r *recorder) snapshot() Report {
	cutoff := r.now().Add(-window)
	summarize := func(stages []string, buckets map[string]*ring) []Summary {
		rows := make([]Summary, 0, len(stages))
		for _, stage := range stages {
			// Sort outside the lock so an admin refresh never stalls a
			// generation worker on percentile calculation.
			r.mu.Lock()
			values := buckets[stage].values
			r.mu.Unlock()
			row := Summary{Stage: stage}
			var durations [maxSamples]int64
			for _, s := range values {
				if s.at.IsZero() || !s.at.After(cutoff) {
					continue
				}
				switch s.result {
				case ok:
					durations[row.OK] = s.ms
					row.OK++
				case failed:
					row.Failed++
				case cancelled:
					row.Cancelled++
				case fallback:
					row.Fallback++
				}
			}
			if row.OK > 0 {
				slices.Sort(durations[:row.OK])
				// Nearest-rank percentiles. Null distinguishes no successes
				// from a genuine zero-millisecond sample.
				p50 := durations[(row.OK*50-1)/100]
				p95 := durations[(row.OK*95-1)/100]
				row.P50MS, row.P95MS = &p50, &p95
			}
			rows = append(rows, row)
		}
		return rows
	}
	return Report{
		WindowMinutes: int(window / time.Minute), MaxSamples: maxSamples,
		Server:  summarize(serverStages, r.server),
		Browser: summarize(browserStages, r.browser),
	}
}
