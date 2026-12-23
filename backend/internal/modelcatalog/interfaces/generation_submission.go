package interfaces

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/platform/database/sqlctx"
	"ccy-canvas/backend/internal/shared/httpx"
)

// Hash the normalized request, not an allowlist of today's model parameters.
// Map keys are sorted by encoding/json. Reference order, explicit seeds and
// tri-state model settings remain significant. Billing and execution metadata
// are assigned independently of the desired output.
func newGenerationSubmission(userID pgtype.UUID, req application.GenerateRequest) (sqlc.GenerationSubmission, error) {
	keyText := strings.TrimSpace(req.RequestID)
	requestID, err := uuid.Parse(keyText)
	if keyText == "" {
		requestID = uuid.New()
	} else if err != nil {
		// Browsers without crypto.randomUUID use a stable non-UUID fallback.
		// Namespace it by owner instead of minting a new UUID on each retry.
		digest := sha256.Sum256([]byte(userID.String() + "\x00" + keyText))
		copy(requestID[:], digest[:16])
	}
	req.RequestID, req.GenerationLogID = "", ""
	req.CreditCost, req.CreditScope, req.CreditReserved = 0, "", false
	if len(req.ReferenceImages) == 0 {
		req.ReferenceImages = nil
	}
	if len(req.ReferenceVideos) == 0 {
		req.ReferenceVideos = nil
	}
	if len(req.ReferenceAudios) == 0 {
		req.ReferenceAudios = nil
	}
	if len(req.TargetTracks) == 0 {
		req.TargetTracks = nil
	}
	if len(req.Parameters) == 0 {
		req.Parameters = nil
	}
	data, err := json.Marshal(req)
	if err != nil {
		return sqlc.GenerationSubmission{}, err
	}
	key := sha256.Sum256(data)
	return sqlc.GenerationSubmission{
		GetInflightGenerationLogByNodeParams: sqlc.GetInflightGenerationLogByNodeParams{
			UserID: userID, NodeID: req.NodeID, ProjectID: req.ProjectID,
			ServiceType: req.ServiceType, Model: req.Model, Prompt: req.Prompt,
			InputKey: hex.EncodeToString(key[:]),
		},
		RequestID: pgtype.UUID{Bytes: requestID, Valid: true},
	}, nil
}

func generationCharge(svc *application.Service, req application.GenerateRequest, cost int32) sqlc.GenerationCharge {
	if cost == 0 || !svc.CreditChargingEnabled() {
		return sqlc.GenerationCharge{}
	}
	return sqlc.GenerationCharge{Amount: cost, Reserve: func(ctx context.Context, tx pgx.Tx, id pgtype.UUID) (string, error) {
		reason := "reserve: " + req.ServiceType + " " + req.Model + " node=" + req.NodeID + " job=" + id.String()
		return svc.ReserveCredits(sqlctx.WithGeneration(ctx, tx, id), req.UserID, req.ProjectID, cost, reason)
	}}
}

func generationSubmissionError(err error) huma.StatusError {
	switch {
	case errors.Is(err, application.ErrInsufficientCredits):
		return huma.Error402PaymentRequired("积分不足，请充值或开通会员后重试")
	case errors.Is(err, application.ErrInsufficientProjectCredits):
		return huma.Error402PaymentRequired("项目积分不足，请联系画布管理员划转积分")
	case errors.Is(err, application.ErrMemberQuotaExceeded):
		return huma.Error402PaymentRequired("你的项目积分额度已用完，请联系画布管理员调整额度")
	case errors.Is(err, application.ErrProjectCreditAccessDenied):
		return huma.Error403Forbidden("无权使用该项目的积分")
	}
	if errors.Is(err, sqlc.ErrGenerationRequestConflict) {
		return huma.Error409Conflict("该请求编号已用于其他生成请求，请核对任务后重试")
	}
	return huma.Error503ServiceUnavailable("无法保存或查询生成任务，请稍后重试")
}

func queuedGenerationResponse(ctx context.Context, id pgtype.UUID) *generateOutput {
	out := &generateOutput{}
	out.Body.Data.GenerateResult = application.GenerateResult{Type: "queued"}
	out.Body.Data.TaskID = formatPgUUID(id)
	out.Body.RequestID = httpx.RequestIDFrom(ctx)
	return out
}
