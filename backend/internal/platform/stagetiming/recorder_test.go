package stagetiming

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestSuccessPercentilesAndOutcomeCounts(t *testing.T) {
	r := newRecorder(time.Now)
	for i := 20; i > 0; i-- {
		r.observe("queue_wait", time.Duration(i)*time.Millisecond, nil)
	}
	for _, err := range []error{context.Canceled, context.DeadlineExceeded, ErrFallback} {
		r.observe("queue_wait", time.Hour, fmt.Errorf("wrapped: %w", err))
	}
	r.observe("queue_wait", -time.Second, nil)
	r.observe("canvas_fetch", time.Second, nil)
	r.observe("unknown", time.Second, nil)
	report := r.snapshot()
	s := report.Server[0]
	if report.WindowMinutes != 30 || report.MaxSamples != 512 || len(report.Server) != 4 || len(report.Browser) != 6 {
		t.Fatalf("wrong report limits or stages: %+v", report)
	}
	if s.OK != 20 || s.Failed != 1 || s.Cancelled != 1 || s.Fallback != 1 || *s.P50MS != 10 || *s.P95MS != 19 {
		t.Fatalf("wrong counts or percentiles: %+v", s)
	}
	if report.Browser[0].OK != 0 || report.Browser[0].P50MS != nil || report.Browser[0].P95MS != nil {
		t.Fatal("server observations contaminated client metrics")
	}
}

func TestRingRetentionAndExpiry(t *testing.T) {
	now := time.Unix(100, 0)
	r := newRecorder(func() time.Time { return now })
	r.observe("model_generation", time.Hour, ErrFallback)
	for range maxSamples {
		r.observe("queue_wait", time.Millisecond, nil)
	}
	now = now.Add(time.Minute)
	r.observe("queue_wait", 0, context.Canceled)
	s := r.snapshot()
	if s.Server[0].OK != 511 || s.Server[0].Cancelled != 1 || s.Server[1].Fallback != 1 {
		t.Fatal("ring cap must only displace the oldest sample of the same stage")
	}
	if s.Server[1].P50MS != nil || s.Server[1].P95MS != nil {
		t.Fatal("no successful samples should produce null percentiles")
	}
	now = now.Add(29 * time.Minute)
	s = r.snapshot()
	if s.Server[0].OK != 0 || s.Server[0].Cancelled != 1 || s.Server[1].Fallback != 0 {
		t.Fatal("window did not expire at the 30-minute boundary")
	}
}

func TestBrowserBatchAtomicAndSeparate(t *testing.T) {
	r := newRecorder(time.Now)
	good := BrowserSample{Stage: "canvas_fetch", DurationMS: 0, Outcome: "ok"}
	for _, bad := range []BrowserSample{
		{"queue_wait", 0, "ok"}, {"foo", 1, "ok"}, {"canvas_fetch", -1, "ok"},
		{"canvas_fetch", 3600001, "ok"}, {"canvas_fetch", 1, "unknown"},
	} {
		if r.recordBrowser([]BrowserSample{good, bad}) {
			t.Fatalf("accepted invalid sample %+v", bad)
		}
	}
	if r.recordBrowser(nil) || r.recordBrowser(make([]BrowserSample, 33)) {
		t.Fatal("accepted invalid batch length")
	}
	if !r.recordBrowser([]BrowserSample{good, {"canvas_fetch", 1, "failed"}, {"canvas_fetch", 3600000, "cancelled"}, {"canvas_fetch", 1, "fallback"}}) {
		t.Fatal("rejected valid samples")
	}
	report := r.snapshot()
	s := report.Browser[0]
	if report.Server[0].OK != 0 || s.OK != 1 || s.Failed != 1 || s.Cancelled != 1 || s.Fallback != 1 || *s.P50MS != 0 || *s.P95MS != 0 {
		t.Fatalf("wrong browser summary: %+v", report)
	}
}

func TestConcurrentSamplesAndReports(t *testing.T) {
	r := newRecorder(time.Now)
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for i := range 512 {
				r.observe("asset_upload", time.Duration(i)*time.Millisecond, nil)
				r.recordBrowser([]BrowserSample{{"image_preview", int64(i), "ok"}})
				if i%32 == 0 {
					r.snapshot()
				}
			}
		})
	}
	wg.Wait()
	report := r.snapshot()
	if report.Server[3].OK != 512 || report.Browser[1].OK != 512 {
		t.Fatal("unexpected ring counts after concurrent writes")
	}
}
