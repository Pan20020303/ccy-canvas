package adminsystem

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"ccy-canvas/backend/internal/platform/authn"
	"ccy-canvas/backend/internal/platform/httpapi"
	"ccy-canvas/backend/internal/platform/stagetiming"
)

type Handler struct {
	storage *StorageManager
	metrics *Metrics
}

func NewHandler(storage *StorageManager) *Handler {
	return &Handler{storage: storage, metrics: NewMetrics()}
}

type storageOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Data StorageView `json:"data"`
	}
}
type metricsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Data ResourceSnapshot `json:"data"`
	}
}
type saveStorageInput struct{ Body StorageInput }

type stageTimingInput struct {
	Body struct {
		Samples []stagetiming.BrowserSample `json:"samples" minItems:"1" maxItems:"32"`
	}
}

func (h *Handler) RegisterRoutes(api huma.API) {
	security := []map[string][]string{{httpapi.SecuritySchemeName: {authn.ScopeAdmin}}}
	huma.Register(api, huma.Operation{OperationID: "admin-storage-read", Method: http.MethodGet, Path: "/api/admin/storage", Security: security, Tags: []string{"Admin"}}, h.readStorage)
	huma.Register(api, huma.Operation{OperationID: "admin-storage-save", Method: http.MethodPut, Path: "/api/admin/storage", Security: security, Tags: []string{"Admin"}}, h.saveStorage)
	huma.Register(api, huma.Operation{OperationID: "admin-system-resources", Method: http.MethodGet, Path: "/api/admin/system/resources", Security: security, Tags: []string{"Admin"}}, h.resources)
	huma.Register(api, huma.Operation{
		OperationID:   "report-browser-stage-timings",
		Method:        http.MethodPost,
		Path:          "/api/app/stage-timings",
		Security:      []map[string][]string{{httpapi.SecuritySchemeName: {}}},
		Tags:          []string{"App"},
		MaxBodyBytes:  16 * 1024,
		DefaultStatus: http.StatusNoContent,
	}, h.reportBrowserTimings)
}

func (h *Handler) reportBrowserTimings(ctx context.Context, in *stageTimingInput) (*struct{}, error) {
	if _, ok := authn.ClaimsFromContext(ctx); !ok {
		return nil, huma.Error401Unauthorized("Authentication required")
	}
	if !stagetiming.RecordBrowser(in.Body.Samples) {
		return nil, huma.Error422UnprocessableEntity("Invalid browser timing samples")
	}
	return nil, nil
}

func (h *Handler) readStorage(ctx context.Context, _ *struct{}) (*storageOutput, error) {
	v, err := h.storage.View(ctx)
	if err != nil {
		return nil, huma.Error503ServiceUnavailable(err.Error())
	}
	out := &storageOutput{CacheControl: "no-store"}
	out.Body.Data = v
	return out, nil
}
func (h *Handler) saveStorage(ctx context.Context, in *saveStorageInput) (*storageOutput, error) {
	v, err := h.storage.Save(ctx, in.Body)
	if errors.Is(err, ErrConflict) {
		return nil, huma.Error409Conflict(err.Error())
	}
	if err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	out := &storageOutput{CacheControl: "no-store"}
	out.Body.Data = v
	return out, nil
}
func (h *Handler) resources(ctx context.Context, _ *struct{}) (*metricsOutput, error) {
	out := &metricsOutput{CacheControl: "no-store"}
	out.Body.Data = h.metrics.Snapshot(ctx)
	return out, nil
}
