package application

import (
	"context"
	"log"
	"strings"
	"time"

	"ccy-canvas/backend/internal/shared/apperror"
)

func (s *Service) rememberProviderTask(logID, providerID, taskID string) {
	if s.repo == nil || logID == "" || taskID == "" || providerID == "" {
		return
	}
	// Task IDs are safe correlation metadata; never log keys or signed URLs.
	log.Printf("[provider_task] log_id=%s provider_id=%s task_id=%s", logID, providerID, taskID)
	// The upstream may just have accepted as the caller is cancelled.
	// A short independent context preserves our recovery handle.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.repo.SetGenerationLogUpstreamTask(ctx, logID, providerID, taskID); err != nil {
		// Continue polling the already-paid job; do not resubmit on failure.
		log.Printf("[provider_task] checkpoint failed log_id=%s task_id=%s", logID, taskID)
	}
}

// Keep recovery separate from submission. Rebuilding a paid request, uploading
// expired references or falling through to a new adapter would create a new job.
func (s *Service) resumeProviderTask(ctx context.Context, c candidateChannel, req GenerateRequest) (*GenerateResult, error) {
	pc := c.cfg
	if pc == nil || pc.ID == "" || pc.ID != req.UpstreamProviderID || isTSProvider(pc) {
		return nil, apperror.New(apperror.CodeInvalidInput, "原任务渠道已变更，请恢复原渠道后查询任务，避免重复生成")
	}
	base := resolveProfileBaseURL(pc, c.baseURL)
	hopBase := isHopBaseProvider(pc, base)
	taskID := req.UpstreamTaskID
	switch {
	case req.ServiceType == "image" && req.Model == hopBaseMidjourneyModel && hopBase:
		return s.pollHopBaseMidjourneyTask(ctx, base, c.apiKey, taskID)
	case req.ServiceType != "video":
		break
	case isVisionularUpscale(pc):
		return pollVisionularTask(ctx, pc, c.baseURL, c.apiKey, taskID)
	case hopBase && req.Model == "wan3.0-video":
		// This adapter always speaks the Wan API irrespective of the profile.
		return s.pollHopBaseWan3Task(ctx, base, c.apiKey, taskID)
	case ResolveProfile(pc).ID == "ark":
		path := "/" + strings.TrimLeft(resolveVideoQueryPath(pc), "/")
		return s.pollVideoArkTask(ctx, base, path, c.apiKey, taskID)
	case ResolveProfile(pc).ID == "dashscope":
		path := "/" + strings.TrimLeft(resolveVideoQueryPath(pc), "/")
		return s.pollVideoDashScopeTask(ctx, base, path, c.apiKey, taskID)
	case hopBase:
		return s.pollHopBaseVideoTask(ctx, base, c.apiKey, taskID)
	}
	return nil, apperror.New(apperror.CodeInvalidInput, "无法确认原任务的查询协议，已停止自动重试。请先核对上游任务，避免重复计费")
}
