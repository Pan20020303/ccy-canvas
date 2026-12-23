package assetstore

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Distinct cold thumbnails queue briefly behind two bounded decoders.
// Singleflight already coalesces concurrent requests for the same version.
func (h *LocalMediaHandler) acquireSlot(ctx context.Context) error {
	select {
	case h.slots <- struct{}{}:
		return nil
	default:
	}
	select {
	case h.waiters <- struct{}{}:
		defer func() { <-h.waiters }()
	default:
		return errThumbnailUnavailable
	}
	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case h.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return errThumbnailUnavailable
	}
}

func (h *LocalMediaHandler) scheduleSweep() {
	now := time.Now().Unix()
	next := h.nextSweep.Load()
	if next > now || !h.nextSweep.CompareAndSwap(next, now+60) {
		return
	}
	go pruneThumbnails(h.cacheDir, 1<<30)
}

// Only published derivatives are candidates. Never touch source files,
// in-progress writes or adjacent media cache entries.
func pruneThumbnails(dir string, budget int64) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	var files []os.FileInfo
	var size int64
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".thumb") {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		files = append(files, info)
		size += info.Size()
	}
	if size <= budget {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].ModTime().Before(files[j].ModTime()) })
	for _, f := range files {
		if size <= budget {
			break
		}
		if os.Remove(filepath.Join(dir, f.Name())) == nil {
			size -= f.Size()
		}
	}
}
