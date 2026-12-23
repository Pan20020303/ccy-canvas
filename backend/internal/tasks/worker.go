package tasks

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/hibiken/asynq"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/redis/go-redis/v9"

	modelapp "ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/platform/stagetiming"
	"ccy-canvas/backend/internal/shared/apperror"
	skillsapp "ccy-canvas/backend/internal/skills/application"
)

// Worker is the consumer side of the Asynq task queue. It owns an
// *asynq.Server (the Redis-polling supervisor + concurrency-bounded
// worker pool) and dispatches each generation task to the model catalog
// Service.
//
// Concurrency: per-queue weights are tuned so video tasks (long, costly)
// don't starve image/text. Total concurrency is the sum of the weights.
//
// Lifecycle: NewWorker creates the server in stopped state; Start() runs
// it in a goroutine; Shutdown() drains gracefully (waits for in-flight
// tasks up to ShutdownTimeout before killing).
type Worker struct {
	server         *asynq.Server
	svc            *modelapp.Service
	queries        *sqlc.Queries
	agentProcessor AgentRunProcessor
	capacity       *generationCapacity
	shutdownOnce   sync.Once
	stopSignals    func()
}

// Paid video jobs can take 30 minutes. An 8-second default drain interrupts
// polling after submit and loses the result even though the vendor completes.
// Keep Docker's stop_grace_period longer than this plus the HTTP drain.
const workerShutdownTimeout = 35 * time.Minute

// AgentRunProcessor is implemented by the skills runtime. Keeping the
// boundary here avoids a tasks -> skills import cycle and lets the existing
// Redis worker host both media and agent jobs.
type AgentRunProcessor interface {
	ProcessAgentRun(ctx context.Context, runID string) error
}

// NewWorker builds the Asynq server with sane concurrency/priority
// defaults. Returns nil when redisAddr is empty (feature flag off).
func NewWorker(redisAddr, redisPassword string, redisDB int, svc *modelapp.Service, queries *sqlc.Queries) *Worker {
	if redisAddr == "" {
		return nil
	}
	server := asynq.NewServer(
		asynq.RedisClientOpt{
			Addr:     redisAddr,
			Password: redisPassword,
			DB:       redisDB,
		},
		asynq.Config{
			ShutdownTimeout: workerShutdownTimeout,
			RetryDelayFunc: func(n int, err error, task *asynq.Task) time.Duration {
				if errors.Is(err, skillsapp.ErrAgentSessionBusy) {
					return time.Second
				}
				return generationRetryDelay(n, err, task)
			},
			IsFailure: func(err error) bool {
				return !errors.Is(err, skillsapp.ErrAgentSessionBusy) && generationIsFailure(err)
			},
			// Total worker pool size. Single-replica backend default.
			// Adjust via env later if you spread workers across machines.
			Concurrency: 20,
			Queues: map[string]int{
				// Higher weight = more share of the 20 slots.
				// Video is intentionally low so a 30 min Sora call
				// can't steal all the workers from fast image/text.
				"text":    6,
				"image":   6,
				"video":   4,
				"audio":   2,
				"asset":   4,
				"agent":   4,
				"default": 2,
			},
			// Asynq's default retry delay is fine (1s, 2s, 4s, 8s, ...).
			ErrorHandler: asynq.ErrorHandlerFunc(func(ctx context.Context, t *asynq.Task, err error) {
				if errors.Is(err, errGenerationCapacity) {
					return
				}
				log.Printf("[tasks] task %s failed (will retry per Asynq policy): %v", t.Type(), err)
			}),
		},
	)
	return &Worker{
		server:  server,
		svc:     svc,
		queries: queries,
		capacity: &generationCapacity{client: redis.NewClient(&redis.Options{
			Addr: redisAddr, Password: redisPassword, DB: redisDB,
		}), prefix: "ccy:generation-capacity:v1:"},
	}
}

// WithAgentRunProcessor attaches the skills runtime before Start is called.
func (w *Worker) WithAgentRunProcessor(processor AgentRunProcessor) *Worker {
	if w != nil {
		w.agentProcessor = processor
	}
	return w
}

// Enabled reports whether the worker is configured.
func (w *Worker) Enabled() bool {
	return w != nil && w.server != nil
}

// Start launches processing. Main owns SIGTERM and the single shutdown path;
// using Asynq.Run would register a second SIGTERM shutdown, allowing main to
// exit while that other goroutine is still draining paid jobs.
func (w *Worker) Start() error {
	if !w.Enabled() {
		return nil
	}
	mux := asynq.NewServeMux()
	mux.HandleFunc(TaskTypeGeneration, w.handleGeneration)
	mux.HandleFunc(TaskTypeAssetPersist, w.handleAssetPersist)
	if w.agentProcessor != nil {
		mux.HandleFunc(TaskTypeAgentRun, w.handleAgentRun)
	}
	if err := w.server.Start(mux); err != nil {
		return err
	}
	w.stopSignals = listenForWorkerQuiesce(w.server.Stop)
	return nil
}

// Shutdown drains the worker pool within the paid-media runtime budget.
func (w *Worker) Shutdown() {
	if !w.Enabled() {
		return
	}
	w.shutdownOnce.Do(func() {
		if w.stopSignals != nil {
			w.stopSignals()
		}
		w.server.Shutdown()
		if w.capacity != nil {
			_ = w.capacity.client.Close()
		}
	})
}

func (w *Worker) handleAgentRun(ctx context.Context, t *asynq.Task) error {
	if w.agentProcessor == nil {
		return fmt.Errorf("agent run processor unavailable: %w", asynq.SkipRetry)
	}
	var p AgentRunPayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		return fmt.Errorf("decode agent payload: %w: %w", err, asynq.SkipRetry)
	}
	if strings.TrimSpace(p.RunID) == "" {
		return fmt.Errorf("agent run id missing: %w", asynq.SkipRetry)
	}
	// ProcessAgentRun returns nil for both successful runs and user-visible
	// terminal failures. A non-nil error means execution or terminal persistence
	// did not complete, so Asynq must retain its retry budget.
	if err := w.agentProcessor.ProcessAgentRun(ctx, p.RunID); err != nil {
		if errors.Is(err, context.Canceled) {
			return fmt.Errorf("agent run %s interrupted: %w", p.RunID, err)
		}
		return fmt.Errorf("agent run %s incomplete: %w", p.RunID, err)
	}
	return nil
}

// handleGeneration is the Asynq callback for a single TaskTypeGeneration
// task. Steps:
//
//  1. Decode the small payload to find LogID.
//  2. Reload the full GenerateRequest from generation_logs.request_payload
//     — the JSONB blob persisted at enqueue time.
//  3. Flip the row to 'running' so frontend polling/SSE knows.
//  4. Call Service.GenerateInline with the worker's ctx. Generate handles
//     its own outcome write (status / result_url / error_msg).
//  5. Return either nil (Asynq marks done), an error (Asynq retries
//     per backoff policy), or asynq.SkipRetry (permanent failure).
func (w *Worker) handleGeneration(ctx context.Context, t *asynq.Task) error {
	var p GenerationPayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		// Malformed payload — no point retrying.
		return fmt.Errorf("decode payload: %w: %w", err, asynq.SkipRetry)
	}

	logUUID, err := parseUUID(p.LogID)
	if err != nil {
		return fmt.Errorf("invalid log id %q: %w: %w", p.LogID, err, asynq.SkipRetry)
	}

	// Load the request payload we persisted at enqueue time.
	row, err := w.queries.LoadGenerationLogPayload(ctx, logUUID)
	if err != nil {
		// DB hiccup — let Asynq retry.
		return fmt.Errorf("load payload: %w", err)
	}

	// Asynq is at-least-once: a process may persist the terminal result and
	// crash before acknowledging the Redis task. On redelivery, never call the
	// provider again for a row that is already terminal (or whose generated
	// asset has moved into the separate persistence stage).
	if shouldSkipRedeliveredGeneration(row.Status) {
		return nil
	}

	// Re-hydrate GenerateRequest from JSONB.
	var req modelapp.GenerateRequest
	if len(row.RequestPayload) == 0 {
		return fmt.Errorf("log %s missing request_payload: %w", p.LogID, asynq.SkipRetry)
	}
	if err := json.Unmarshal(row.RequestPayload, &req); err != nil {
		return fmt.Errorf("decode request_payload: %w: %w", err, asynq.SkipRetry)
	}
	started := restoreProviderCheckpoint(&req, row.RequestPayload)
	// Use the durable record for billing, event routing and recovery. Redis
	// carries just a routing hint and may predate a migration or repair.
	req.GenerationLogID, req.UserID, req.NodeID = row.ID.String(), row.UserID.String(), row.NodeID
	req.ServiceType, req.Model = row.ServiceType, row.Model
	p.ServiceType = row.ServiceType
	if guardErr := validateMediaRedelivery(req, row.Status, started); guardErr != nil {
		// If the process died before its paid-task checkpoint reached the DB,
		// there is no safe way to infer whether the provider accepted the POST.
		// Fail visibly instead of treating a redelivery as a fresh generation.
		w.svc.FinalizeFailure(req, guardErr, elapsedSinceEnqueue(p))
		return fmt.Errorf("%w: %w", guardErr, asynq.SkipRetry)
	}

	// Text tasks have one absolute wall-clock budget measured from the first
	// enqueue, not a fresh 15-minute allowance on every Asynq retry. Early
	// network failures may still retry, but every attempt inherits the same
	// deadline and the final attempt settles the DB row once that budget ends.
	runCtx := ctx
	cancelRun := func() {}
	textDeadline, hasTextDeadline := absoluteTextTaskDeadline(p)
	if hasTextDeadline {
		if !time.Now().Before(textDeadline) {
			runtimeErr := textTaskRuntimeExceededError(timeoutForServiceType("text"))
			w.svc.FinalizeFailure(req, runtimeErr, elapsedSinceEnqueue(p))
			return fmt.Errorf("%w: %w", runtimeErr, asynq.SkipRetry)
		}
		runCtx, cancelRun = context.WithDeadline(ctx, textDeadline)
	}
	defer cancelRun()

	// Acquire before marking running or calling the provider. Busy jobs stay
	// durable and queued; yielding releases the worker slot for other tasks.
	release, capacityErr := w.capacity.acquire(runCtx, req)
	if capacityErr != nil {
		if errors.Is(capacityErr, errGenerationCapacity) {
			return capacityErr
		}
		w.svc.FinalizeFailure(req, capacityErr, elapsedSinceEnqueue(p))
		return fmt.Errorf("%w: %w", capacityErr, asynq.SkipRetry)
	}
	defer func() {
		// On a forced abort, retain the lease until its original deadline;
		// the remote provider may still be generating after disconnect.
		if runCtx.Err() == nil {
			release()
		}
	}()

	// Competes atomically with queued cancellation. Never call a provider if
	// cancellation won, or if the database cannot confirm execution ownership.
	claimed, err := w.queries.ClaimGenerationExecution(ctx, logUUID, req.UpstreamTaskID != "")
	if err != nil {
		return fmt.Errorf("claim generation execution: %w", err)
	}
	if !claimed {
		return nil
	}

	if p.EnqueuedAt > 0 && !started && row.Status != "retrying" {
		stagetiming.Observe("queue_wait", elapsedSinceEnqueue(p), nil)
	}

	// Hand off to the model catalog. GenerateInline runs the upstream call
	// synchronously using this ctx. On *success* it persists the result and
	// publishes the SSE event itself; on *failure* it persists nothing and
	// returns the error, leaving the terminal-vs-retry decision to us.
	startedAt := time.Now()
	_, runErr := w.svc.GenerateInline(runCtx, req)
	if runErr == nil {
		return nil
	}
	duration := time.Since(startedAt)
	if shouldResumeMidjourneyAfterFailure(req, runErr) {
		retried, _ := asynq.GetRetryCount(ctx)
		maxRetry, _ := asynq.GetMaxRetry(ctx)
		if maxRetry > 0 && retried >= maxRetry {
			w.svc.FinalizeFailure(req, modelapp.ErrMidjourneyResultPersistence, duration)
			return fmt.Errorf("%w: %w", runErr, asynq.SkipRetry)
		}
		// The next delivery reloads the checkpoint before dispatch. Even when
		// the DB was down for the checkpoint write too, the guard above forbids
		// a new POST. Ordinary paid media failures remain non-retryable below.
		log.Printf("[tasks] Midjourney result recovery for log %s (attempt %d/%d)", p.LogID, retried+1, maxRetry)
		return runErr
	}

	// The shared absolute text deadline won. Persist one terminal error and
	// stop Asynq retries; otherwise MaxRetry would give the next delivery a new
	// per-attempt timeout and the task could run far beyond 15 minutes.
	if hasTextDeadline && (runCtx.Err() == context.DeadlineExceeded || !time.Now().Before(textDeadline)) {
		runtimeErr := textTaskRuntimeExceededError(timeoutForServiceType("text"))
		w.svc.FinalizeFailure(req, runtimeErr, elapsedSinceEnqueue(p))
		return fmt.Errorf("%w: %w", runtimeErr, asynq.SkipRetry)
	}

	// Classify error: 4xx-ish "user fixed input wrong" errors are
	// permanent — no point burning retries on them. Persist the terminal
	// error now and short-circuit retries.
	if isPermanentError(runErr) {
		log.Printf("[tasks] permanent failure for log %s: %v", p.LogID, runErr)
		w.svc.FinalizeFailure(req, runErr, duration)
		return fmt.Errorf("%w: %w", runErr, asynq.SkipRetry)
	}

	// Timeout on a non-idempotent media generation (image/video/audio): the
	// upstream task may still be running (Manju async tasks finish in
	// minutes) or already done. Retrying would submit a brand-new gateway
	// task — duplicate generation + double charge — while never recovering
	// the original. Covers both a request-level deadline and an exhausted
	// async-poll window. Treat as terminal — do NOT retry.
	if isMediaGeneration(p.ServiceType) && isGenerationTimeout(runErr) {
		log.Printf("[tasks] media generation timed out for log %s (no retry, upstream task may still be running): %v", p.LogID, runErr)
		w.svc.FinalizeFailure(req, errTimeoutNoRetry(runErr), duration)
		return fmt.Errorf("%w: %w", runErr, asynq.SkipRetry)
	}

	// Every media generation submit is paid and non-idempotent. Once the
	// provider call has returned any error (including 404/429/5xx or a network
	// failure), replaying the Asynq task would submit the same generation again
	// and may charge twice. Persist the first failure immediately. Text remains
	// retryable because it does not create a separate paid media task.
	if !shouldRetryGenerationFailure(p.ServiceType) {
		log.Printf("[tasks] media generation failed for log %s (no retry): %v", p.LogID, runErr)
		w.svc.FinalizeFailure(req, runErr, duration)
		return fmt.Errorf("%w: %w", runErr, asynq.SkipRetry)
	}

	// Transient TEXT failure (network, 5xx upstream, lease loss). If retries are
	// exhausted, persist the terminal error now — no later attempt will.
	// Otherwise leave the row 'running' and return the error so Asynq
	// retries after backoff; the node keeps spinning instead of flashing
	// to 'error' and back.
	retried, _ := asynq.GetRetryCount(ctx)
	maxRetry, _ := asynq.GetMaxRetry(ctx)
	if maxRetry > 0 && retried >= maxRetry {
		log.Printf("[tasks] transient failure exhausted retries for log %s: %v", p.LogID, runErr)
		w.svc.FinalizeFailure(req, runErr, duration)
		return runErr
	}
	log.Printf("[tasks] transient failure for log %s (attempt %d/%d), will retry: %v", p.LogID, retried+1, maxRetry, runErr)
	return runErr
}

// Only the worker's database payload may supply recovery handles. The public
// GenerateRequest JSON decoder deliberately ignores these internal fields.
// Even a partial checkpoint is evidence that a submission may have started.
func restoreProviderCheckpoint(req *modelapp.GenerateRequest, payload []byte) bool {
	var checkpoint struct {
		StartedAt       string `json:"_execution_started_at"`
		LegacyProjectID string `json:"ProjectID"`
		TaskID          string `json:"_upstream_task_id"`
		ProviderID      string `json:"_upstream_provider_id"`
		Task            *struct {
			TaskID     string `json:"task_id"`
			ProviderID string `json:"provider_config_id"`
		} `json:"_upstream_task"`
	}
	if json.Unmarshal(payload, &checkpoint) != nil {
		return true
	}
	if req.ProjectID == "" {
		req.ProjectID = checkpoint.LegacyProjectID
	}
	taskID, providerID := checkpoint.TaskID, checkpoint.ProviderID
	if nested := checkpoint.Task; nested != nil {
		// Never mix halves of distinct records, or guess between conflicting IDs.
		if (taskID != "" || providerID != "") && (taskID != nested.TaskID || providerID != nested.ProviderID) {
			return true
		}
		taskID, providerID = nested.TaskID, nested.ProviderID
	}
	if strings.TrimSpace(taskID) == "" || strings.TrimSpace(providerID) == "" ||
		(req.ProviderConfigID != "" && req.ProviderConfigID != providerID) {
		return checkpoint.StartedAt != "" || checkpoint.Task != nil || taskID != "" || providerID != ""
	}
	req.UpstreamTaskID, req.UpstreamProviderID = taskID, providerID
	req.ProviderConfigID = providerID
	return true
}

func isMidjourneyRequest(req modelapp.GenerateRequest) bool {
	return req.ServiceType == "image" && strings.EqualFold(strings.TrimSpace(req.Model), "midjourney-v8-2")
}

func validateMediaRedelivery(req modelapp.GenerateRequest, status string, started bool) error {
	if !isMediaGeneration(req.ServiceType) || (!started && status != "running" && status != "retrying") {
		return nil
	}
	if req.UpstreamTaskID == "" || req.UpstreamProviderID == "" {
		return apperror.New(apperror.CodeInvalidInput, "媒体任务已开始，但无法确认原任务编号或渠道。已停止自动重试，请先核对上游任务，避免重复计费")
	}
	return nil
}

func shouldResumeMidjourneyAfterFailure(req modelapp.GenerateRequest, err error) bool {
	if !isMidjourneyRequest(req) || err == nil {
		return false
	}
	if errors.Is(err, modelapp.ErrMidjourneyResultPersistence) {
		return true
	}
	return req.UpstreamTaskID != "" && req.UpstreamProviderID != "" && !isPermanentError(err) && !isGenerationTimeout(err)
}

// shouldSkipRedeliveredGeneration protects the at-least-once Redis delivery
// boundary. "persisting" is not terminal to the UI, but generation itself is
// complete and the separate asset:persist task owns the remaining work.
func shouldSkipRedeliveredGeneration(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "success", "succeeded", "completed", "error", "failed", "dead",
		"cancelled", "canceled", "persisting":
		return true
	default:
		return false
	}
}

func absoluteTextTaskDeadline(p GenerationPayload) (time.Time, bool) {
	if !strings.EqualFold(strings.TrimSpace(p.ServiceType), "text") || p.EnqueuedAt <= 0 {
		return time.Time{}, false
	}
	return time.Unix(p.EnqueuedAt, 0).Add(timeoutForServiceType("text")), true
}

func elapsedSinceEnqueue(p GenerationPayload) time.Duration {
	if p.EnqueuedAt <= 0 {
		return 0
	}
	elapsed := time.Since(time.Unix(p.EnqueuedAt, 0))
	if elapsed < 0 {
		return 0
	}
	return elapsed
}

func textTaskRuntimeExceededError(budget time.Duration) error {
	return fmt.Errorf("文字任务超过总运行上限 %s，已停止重试", budget.Round(time.Second))
}

func (w *Worker) handleAssetPersist(ctx context.Context, t *asynq.Task) error {
	var p AssetPersistPayload
	if err := json.Unmarshal(t.Payload(), &p); err != nil {
		return fmt.Errorf("decode asset payload: %w: %w", err, asynq.SkipRetry)
	}
	if p.LogID == "" || p.StagingPath == "" || p.COSKey == "" {
		return fmt.Errorf("invalid asset persist payload for log %q: %w", p.LogID, asynq.SkipRetry)
	}
	if w.svc == nil {
		return fmt.Errorf("modelcatalog service unavailable")
	}
	attempt, _ := asynq.GetRetryCount(ctx)
	if w.queries != nil {
		id, err := parseUUID(p.LogID)
		if err != nil {
			return asynq.SkipRetry
		}
		row, err := w.queries.LoadGenerationAsset(ctx, id)
		if err != nil {
			return err
		}
		if row.Status != "persisting" || row.CosKey != p.COSKey {
			return nil
		}
		p.UserID, p.ProjectID, p.NodeID = row.UserID.String(), row.ProjectID, row.NodeID
		p.ServiceType, p.StagingPath, p.StagingURL = row.ServiceType, row.StagingPath, row.StagingUrl
		p.Retry = p.Retry || row.RetryCount > 0
		if row.PersistingSince.Valid {
			p.EnqueuedAt = row.PersistingSince.Time.Unix()
		}
	}
	err := w.svc.PromoteStagedAssetForLog(ctx, modelapp.AssetPersistPayload{
		ProjectID: p.ProjectID, Retry: p.Retry || attempt > 0,
		LogID:       p.LogID,
		UserID:      p.UserID,
		NodeID:      p.NodeID,
		ServiceType: p.ServiceType,
		StagingPath: p.StagingPath,
		StagingURL:  p.StagingURL,
		COSKey:      p.COSKey,
		ContentType: p.ContentType,
		EnqueuedAt:  p.EnqueuedAt,
	})
	if err == nil {
		return nil
	}
	maximum, hasLimit := asynq.GetMaxRetry(ctx)
	if (hasLimit && attempt >= maximum) || (p.EnqueuedAt > 0 && time.Since(time.Unix(p.EnqueuedAt, 0)) >= 24*time.Hour) {
		if logUUID, parseErr := parseUUID(p.LogID); parseErr == nil && w.queries != nil {
			if dbErr := w.queries.MarkGenerationLogAssetFailed(ctx, logUUID, "cos_failed", "转存失败，已保留本地预览，请联系管理员恢复文件"); dbErr != nil {
				return dbErr
			}
		}
		return fmt.Errorf("asset persist window exhausted: %w: %w", err, asynq.SkipRetry)
	}
	return err
}

// isMediaGeneration reports whether the service type produces a paid,
// non-idempotent media asset where a duplicate upstream call (from a retry)
// would re-generate and re-charge. Text is excluded — it's cheap and
// effectively idempotent, so retrying a timed-out text call is acceptable.
func isMediaGeneration(serviceType string) bool {
	switch serviceType {
	case "image", "video", "audio":
		return true
	default:
		return false
	}
}

// shouldRetryGenerationFailure centralizes the replay policy after an
// upstream generation attempt has failed. Media submits are never replayed;
// only text generation may use the queue's transient-error retry budget.
func shouldRetryGenerationFailure(serviceType string) bool {
	return !isMediaGeneration(serviceType)
}

// isGenerationTimeout reports whether err is any kind of generation timeout
// that means "the upstream task may still be running" — a request-level
// deadline, or an exhausted async-poll window. For media generation these
// must not be retried (a retry submits a new gateway task = duplicate).
func isGenerationTimeout(err error) bool {
	if modelapp.IsRequestDeadlineTimeout(err) {
		return true
	}
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "timed out after polling") ||
		strings.Contains(msg, "image generation timed out") ||
		strings.Contains(msg, "generation timed out")
}

// errTimeoutNoRetry wraps a timeout error with a user-facing message that
// explains why it wasn't retried (so the node's error text is actionable).
func errTimeoutNoRetry(err error) error {
	return fmt.Errorf("生成超时：上游可能已生成但未在超时窗口内返回；为避免重复扣费未自动重试，请稍后重试 (%w)", err)
}

// isPermanentError returns true for failures that retries won't fix.
// 429 is intentionally NOT permanent: in single-channel mode a later retry
// should hit the same channel instead of locking or switching it.
func isPermanentError(err error) bool {
	if err == nil {
		return false
	}
	var ae *apperror.Error
	if errors.As(err, &ae) {
		if ae.Code == apperror.CodeInvalidInput {
			return true
		}
		if ae.Code == apperror.CodeUpstreamUnavailable || ae.Code == apperror.CodeValidation {
			return !ae.Retryable
		}
	}
	msg := strings.ToLower(err.Error())
	switch {
	case strings.Contains(msg, "http 400"):
		return true
	case strings.Contains(msg, "http 401"):
		return true
	case strings.Contains(msg, "http 403"):
		return true
	case strings.Contains(msg, "http 404"):
		return true
	case strings.Contains(msg, "http 422"):
		return true
	case strings.Contains(msg, "unauthorized"):
		return true
	case strings.Contains(msg, "forbidden"):
		return true
	case strings.Contains(msg, "datainspectionfailed"):
		return true
	case strings.Contains(msg, "green net check failed"):
		return true
	case strings.Contains(msg, "input data may contain inappropriate content"):
		return true
	case strings.Contains(msg, "invalidparameter"):
		return true
	case strings.Contains(msg, "invalid parameter"):
		return true
	case strings.Contains(msg, "asset persistence failed"):
		return true
	}
	return false
}

// parseUUID converts a hex string UUID to pgtype.UUID. Mirrors what
// the modelcatalog repository does internally.
func parseUUID(s string) (pgtype.UUID, error) {
	var u pgtype.UUID
	if err := u.Scan(s); err != nil {
		return u, err
	}
	return u, nil
}
