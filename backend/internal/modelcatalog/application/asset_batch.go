package application

import (
	"context"
	"fmt"
	"log"
	"os"
	"strings"
	"sync"
	"time"
)

type batchAsset struct {
	url          string
	err          error
	local        bool
	promotedPath string
}

// Limit simultaneous provider downloads/uploads per batch. The collector
// owns order, events and the final result, including strict four-image jobs.
func (s *Service) persistBatch(ctx context.Context, req GenerateRequest, result *GenerateResult, started time.Time, c candidateChannel, strict bool) (generatedAssetPersistenceOutcome, error) {
	out := generatedAssetPersistenceOutcome{cacheHit: true}
	n := len(result.ContentList)
	entries := make([]batchAsset, n)
	jobs := make(chan int, n)
	for i := range entries {
		jobs <- i
	}
	close(jobs)
	var wg sync.WaitGroup
	var mu sync.Mutex
	previews := make([]string, n)
	publish := func(i int, url string) {
		if req.GenerationLogID == "" || s.eventBus == nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		previews[i] = url
		ordered := make([]string, 0, n)
		indices := make([]int, 0, n)
		for index, v := range previews {
			if v != "" {
				ordered = append(ordered, v)
				indices = append(indices, index)
			}
		}
		if len(ordered) > 0 {
			s.publishTaskEventWithStatus(req, &GenerateResult{Type: "url", Content: ordered[0], ContentList: ordered, ResultIndices: indices}, nil, time.Since(started), "persisting")
		}
	}
	for range min(n, 3) {
		wg.Go(func() {
			for i := range jobs {
				raw := strings.TrimSpace(result.ContentList[i])
				if raw == "" {
					entries[i].err = fmt.Errorf("missing result")
					continue
				}
				staged, err := StageRemoteAssetWithProviderAuth(ctx, raw, c.baseURL, c.apiKey)
				if err == nil {
					err = validateGeneratedAsset(staged, req.ServiceType)
				}
				if err != nil {
					if staged.LocalPath != "" {
						_ = os.Remove(staged.LocalPath)
					}
					entries[i].err = err
					continue
				}
				publish(i, staged.StagingURL)
				url, err := uploadStagedAsset(ctx, staged)
				if err != nil {
					log.Printf("[modelcatalog] batch %s entry %d using local copy: %v", req.GenerationLogID, i+1, err)
					url = staged.StagingURL
					entries[i].local = true
				}
				if err == nil && url != staged.StagingURL {
					entries[i].promotedPath = staged.LocalPath
				}
				entries[i].url = url
			}
		})
	}
	wg.Wait()
	urls := make([]string, 0, n)
	indices := make([]int, 0, n)
	for i, entry := range entries {
		if entry.err != nil {
			if i == 0 || strict {
				return out, fmt.Errorf("asset persistence failed: image %d/%d: %w", i+1, n, entry.err)
			}
			out.cacheHit = false
			continue
		}
		if entry.local {
			out.cacheHit = false
		}
		if entry.promotedPath != "" {
			result.promotedPaths = append(result.promotedPaths, entry.promotedPath)
		}
		urls = append(urls, entry.url)
		indices = append(indices, i)
	}
	result.ResultIndices = indices
	result.ContentList = urls
	result.Content = urls[0]
	if !out.cacheHit {
		s.markGenerationAssetTemporary(req.GenerationLogID, nil)
	}
	return out, nil
}
