package adminsystem

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"ccy-canvas/backend/internal/platform/authn"
	"ccy-canvas/backend/internal/platform/httpapi"
	"ccy-canvas/backend/internal/platform/session"
	"ccy-canvas/backend/internal/platform/stagetiming"
)

func TestStageTimingUploadAndAdminRead(t *testing.T) {
	router := chi.NewMux()
	api := httpapi.New(router)
	sessions := session.NewManager(strings.Repeat("s", 32), false)
	api.UseMiddleware(authn.Middleware(api, sessions))
	NewHandler(nil).RegisterRoutes(api)
	request := func(role, method, path, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if role != "" {
			cookie, err := sessions.NewCookie("user-id", role)
			if err != nil {
				t.Fatal(err)
			}
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", role, path, rec.Code, want, rec.Body)
		}
		return rec
	}
	const upload = "/api/app/stage-timings"
	const read = "/api/admin/system/resources"
	const sample = `{"stage":"canvas_fetch","duration_ms":123,"outcome":"ok"}`
	const batch = `{"samples":[` + sample + `]}`
	request("", "POST", upload, batch, http.StatusUnauthorized)
	request("member", "GET", read, "", http.StatusForbidden)
	before := stagetiming.Snapshot()
	for _, invalid := range []string{
		`{"samples":[]}`,
		`{"samples":[` + strings.Repeat(sample+",", 32) + sample + `]}`,
		strings.Replace(batch, "canvas_fetch", "asset_stage", 1),
		strings.Replace(batch, "canvas_fetch", "unknown", 1),
		strings.Replace(batch, "123", "-1", 1),
		strings.Replace(batch, "123", "3600001", 1),
		strings.Replace(batch, `"duration_ms":123,`, "", 1),
		strings.Replace(batch, "ok", "other", 1),
		`{"samples":[` + sample + `,{"stage":"queue_wait","duration_ms":12,"outcome":"ok"}]}`,
	} {
		request("member", "POST", upload, invalid, 422)
	}
	request("member", "POST", upload, strings.Repeat(" ", 16*1024)+batch, 413)
	request("member", "POST", upload, batch, 204)
	stagetiming.Observe("asset_upload", time.Second, nil)
	rec := request("admin", "GET", read, "", 200)
	var payload struct {
		Data ResourceSnapshot `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	after := payload.Data.StageTimings
	if after.Browser[0].OK != before.Browser[0].OK+1 || after.Server[3].OK != before.Server[3].OK+1 ||
		after.Server[0].OK != before.Server[0].OK || after.Server[2].OK != before.Server[2].OK {
		t.Fatalf("timing source or batch validation failed: %+v", after)
	}
}
