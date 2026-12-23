package interfaces

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"ccy-canvas/backend/internal/platform/session"
)

func TestDownloadLinksRequireAuthenticationAndRejectPrivateTargets(t *testing.T) {
	manager := session.NewManager("01234567890123456789012345678901", false)
	handler := downloadLinkHandler(manager)
	response := httptest.NewRecorder()
	handler(response, httptest.NewRequest(http.MethodGet, "/api/app/download-link?url=https://example.com/video.mp4", nil))
	if response.Code != http.StatusUnauthorized || response.Header().Get("Location") != "" {
		t.Fatal("unauthenticated request received download access")
	}
	cookie, err := manager.NewCookie("download-test-user", "member")
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"http://127.0.0.1/secrets", "file:///etc/passwd", "http://169.254.169.254/latest/meta-data"} {
		request := httptest.NewRequest(http.MethodGet, "/api/app/download-link?url="+url.QueryEscape(target), nil)
		request.AddCookie(cookie)
		response := httptest.NewRecorder()
		handler(response, request)
		if response.Code != http.StatusBadRequest || response.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("private target was not refused: status=%d", response.Code)
		}
	}
}
