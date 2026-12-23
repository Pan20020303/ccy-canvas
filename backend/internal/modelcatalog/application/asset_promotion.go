package application

import (
	"context"
	"fmt"
	"os"
	"time"

	"ccy-canvas/backend/internal/platform/assetstore"
	"ccy-canvas/backend/internal/platform/stagetiming"
)

func (s *Service) PromoteStagedAssetForLog(ctx context.Context, p AssetPersistPayload) error {
	if p.LogID == "" || p.COSKey == "" || p.StagingPath == "" || s.repo == nil {
		return fmt.Errorf("missing durable asset transfer context")
	}
	var url string
	if p.Retry {
		lookup, cancel := context.WithTimeout(ctx, 10*time.Second)
		url = assetstore.ExistingGeneratedURL(lookup, p.COSKey, p.StagingPath)
		cancel()
	}
	if url == "" {
		var err error
		started := time.Now()
		url, err = assetstore.UploadFile(ctx, p.COSKey, p.StagingPath, p.ContentType)
		stagetiming.Observe("asset_upload", time.Since(started), err)
		if err != nil {
			_ = s.repo.MarkGenerationLogAssetFailed(ctx, p.LogID, "persisting", "转存暂时失败，正在重试")
			return err
		}
	}
	if err := s.repo.MarkGenerationLogAssetReady(ctx, p.LogID, url, 0); err != nil {
		return err
	}
	if s.cache != nil {
		s.cache.Delete(ctx, generationTaskCacheKey(p.LogID))
	}
	if url != p.StagingURL {
		_ = os.Remove(p.StagingPath)
	}
	s.publishTaskEvent(GenerateRequest{
		GenerationLogID: p.LogID, UserID: p.UserID, ProjectID: p.ProjectID,
		NodeID: p.NodeID, ServiceType: p.ServiceType,
	}, &GenerateResult{Type: "url", Content: url}, nil, 0)
	return nil
}

// Synchronous and multi-image jobs keep their staging files until the
// entire result (including the URL list) is durably committed.
func (r *GenerateResult) releaseStaging() {
	if r == nil {
		return
	}
	for _, path := range r.promotedPaths {
		_ = os.Remove(path)
	}
	r.promotedPaths = nil
}
