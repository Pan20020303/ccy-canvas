// Text-generation token-streaming SSE handler. Lives outside the huma router
// (huma envelopes responses in JSON, which breaks SSE) and streams provider
// deltas straight through to the canvas text node.
//
// Client uses fetch()+ReadableStream (EventSource can't POST a body), but the
// wire format is the same `data: {json}\n\n` SSE the task stream uses:
//   - {"type":"token","content":"..."}  one per provider delta
//   - {"type":"done","content":"<full text>"}  terminal success
//   - {"type":"error","message":"..."}  terminal failure
// plus a `: connected` sentinel on open. Credits are reserved up-front (402
// before the stream starts). Empty output, a disconnect or interrupted
// processing is refunded. Provider errors after useful partial text are billed.

package interfaces

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"

	modelapp "ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/platform/session"
	"ccy-canvas/backend/internal/shared/apperror"
	"ccy-canvas/backend/internal/shared/httpx"
)

type TextStreamRouter struct {
	svc      *modelapp.Service
	sessions session.Manager
	q        *sqlc.Queries
}

func NewTextStreamRouter(svc *modelapp.Service, sessions session.Manager, q *sqlc.Queries) *TextStreamRouter {
	return &TextStreamRouter{svc: svc, sessions: sessions, q: q}
}

// RegisterChi attaches POST /api/app/text/stream to the supplied router.
func (rt *TextStreamRouter) RegisterChi(r chi.Router) {
	r.Post("/api/app/text/stream", rt.handleStream)
}

type textStreamBody struct {
	RequestID        string   `json:"request_id"`
	Model            string   `json:"model"`
	ProviderConfigID string   `json:"provider_config_id"`
	Prompt           string   `json:"prompt"`
	NodeID           string   `json:"node_id"`
	ProjectID        string   `json:"project_id"`
	ImageUrls        []string `json:"image_urls"` // 视觉文本模型(qwen3.7-plus 等)的参考图
}

func (rt *TextStreamRouter) handleStream(w http.ResponseWriter, r *http.Request) {
	// Cookie auth — same pattern as the task stream handler.
	cookie, err := r.Cookie(session.CookieName)
	if err != nil || cookie.Value == "" {
		httpx.WriteJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "Authentication required"})
		return
	}
	claims, err := rt.sessions.ParseContext(r.Context(), cookie.Value)
	if err != nil || claims.UserID == "" {
		httpx.WriteJSON(w, r, http.StatusUnauthorized, map[string]string{"error": "Invalid session"})
		return
	}

	var body textStreamBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		httpx.WriteJSON(w, r, http.StatusBadRequest, map[string]string{"error": "Invalid request body"})
		return
	}
	if strings.TrimSpace(body.Prompt) == "" {
		httpx.WriteJSON(w, r, http.StatusBadRequest, map[string]string{"error": "Prompt is required"})
		return
	}

	// Collab read-only: visitors can't generate (defense-in-depth mirroring the
	// regular /generate handler; the frontend also early-returns for visitors).
	// Only enforced when a project_id is supplied; unknown/lookup-error is let
	// through (canvas-write guards still apply elsewhere).
	if pid := strings.TrimSpace(body.ProjectID); pid != "" && rt.q != nil {
		if isProjectVisitor(r.Context(), rt.q, pid, claims.UserID) {
			httpx.WriteJSON(w, r, http.StatusForbidden, map[string]string{"error": "你是访问者(只读)，无法在该协作项目生成"})
			return
		}
	}

	genReq := modelapp.GenerateRequest{
		ProjectID: strings.TrimSpace(body.ProjectID), UserID: claims.UserID, NodeID: body.NodeID,
		ServiceType:      "text",
		ProviderConfigID: body.ProviderConfigID,
		Model:            body.Model,
		Prompt:           body.Prompt,
		ReferenceImages:  body.ImageUrls,
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		httpx.WriteJSON(w, r, http.StatusServiceUnavailable, map[string]string{"error": "当前连接不支持文字流"})
		return
	}
	cost, err := rt.svc.QuoteGeneration(&genReq)
	if err != nil {
		httpx.WriteJSON(w, r, http.StatusBadRequest, map[string]string{"error": apperror.PublicMessage(err)})
		return
	}
	budget := modelapp.TextStreamBudget()
	charge := generationCharge(rt.svc, genReq, cost)
	var receipt pgtype.UUID
	if charge.Amount > 0 {
		var uid pgtype.UUID
		if rt.q == nil || uid.Scan(claims.UserID) != nil || !uid.Valid {
			httpx.WriteJSON(w, r, http.StatusServiceUnavailable, map[string]string{"error": "生成计费暂时不可用"})
			return
		}
		receipt, err = rt.q.ReserveTextStream(r.Context(), uid, genReq.ProjectID, strings.TrimSpace(body.RequestID), charge, budget+2*time.Minute)
		if errors.Is(err, sqlc.ErrStreamAlreadySubmitted) {
			httpx.WriteJSON(w, r, http.StatusConflict, map[string]string{"error": "此文字生成请求已提交，请核对原请求，避免重复计费"})
			return
		}
		if err != nil {
			apiErr := generationSubmissionError(err)
			httpx.WriteJSON(w, r, apiErr.GetStatus(), map[string]string{"error": apiErr.Error()})
			return
		}
	}

	// Default to a refund on an early disconnect, a failed initial write,
	// or panic. A process crash is recovered by the expired-receipt sweeper.
	refund, reason := true, "failed"
	defer func() {
		if rec := recover(); rec != nil {
			refund, reason = true, "panic"
			log.Printf("[text-stream] recovered panic for node %s: %v", body.NodeID, rec)
		}
		if receipt.Valid {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := rt.q.SettleTextStream(ctx, receipt, refund, "refund: text stream "+reason+" "+receipt.String()); err != nil {
				log.Printf("[credits] stream settlement deferred to reconciliation job=%s err=%v", receipt.String(), err)
			}
		}
	}()

	// SSE headers. X-Accel-Buffering disables nginx buffering for real-time.
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	streamCtx, cancelStream := context.WithTimeout(r.Context(), budget)
	defer cancelStream()
	var writeMu sync.Mutex
	writeFrame := func(v any) error {
		payload, merr := json.Marshal(v)
		if merr != nil {
			return merr
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, werr := fmt.Fprintf(w, "data: %s\n\n", payload); werr != nil {
			cancelStream()
			return werr
		}
		flusher.Flush()
		return nil
	}

	writeComment := func(comment string) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, err := fmt.Fprintf(w, ": %s\n\n", comment); err != nil {
			return err
		}
		flusher.Flush()
		return nil
	}

	if err := writeComment("connected"); err != nil {
		return
	}

	heartbeatDone := make(chan struct{})
	heartbeatExited := make(chan struct{})
	var stopHeartbeatOnce sync.Once
	stopHeartbeat := func() {
		stopHeartbeatOnce.Do(func() { close(heartbeatDone) })
		<-heartbeatExited
	}
	defer stopHeartbeat()
	go func() {
		defer close(heartbeatExited)
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-heartbeatDone:
				return
			case <-streamCtx.Done():
				return
			case <-ticker.C:
				if err := writeComment("ping"); err != nil {
					cancelStream()
					return
				}
			}
		}
	}()

	full, serr := rt.svc.StreamText(streamCtx, genReq, func(delta string) error {
		return writeFrame(map[string]string{"type": "token", "content": delta})
	})
	stopHeartbeat()
	if serr != nil {
		clientGone := r.Context().Err() != nil || streamCtx.Err() != nil || errors.Is(serr, context.Canceled) || errors.Is(serr, context.DeadlineExceeded)
		// Preserve the existing policy for a provider error after usable partial text.
		refund = clientGone || strings.TrimSpace(full) == ""
		reason = refundReasonForStream(clientGone)
		_ = writeFrame(map[string]string{"type": "error", "message": apperror.PublicMessage(serr)})
		return
	}
	writeErr := writeFrame(map[string]string{"type": "done", "content": full})
	refund = writeErr != nil || streamCtx.Err() != nil || strings.TrimSpace(full) == ""
}

func refundReasonForStream(clientGone bool) string {
	if clientGone {
		return "canceled"
	}
	return "failed"
}
