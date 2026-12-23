package interfaces

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"

	"ccy-canvas/backend/internal/platform/session"
)

func TestDownloadProbeOnlyOffersReadableMedia(t *testing.T) {
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	for _, status := range []int{http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusUnavailableForLegalReasons, http.StatusServiceUnavailable, http.StatusPartialContent} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.Header.Get("Range") != "bytes=0-511" {
					t.Error("probe must only read a bounded range")
				}
				w.Header().Set("Content-Type", "image/png")
				w.WriteHeader(status)
				_, _ = w.Write([]byte("media bytes"))
			}))
			defer server.Close()
			result := inspectDownloadSource(context.Background(), server.URL+"/image.png")
			if status == http.StatusPartialContent {
				if result.URL == "" || result.SourceStatus != 0 {
					t.Fatal("readable media did not receive a download link")
				}
			} else if status == http.StatusServiceUnavailable {
				if result.URL != "" || result.SourceStatus != 0 {
					t.Fatal("transient failure should retain the proxy fallback")
				}
			} else if result.URL != "" || result.SourceStatus != status {
				t.Fatal("permanent storage failure produced a download link or lost its cause")
			}
		})
	}
}

func TestDownloadProbeDoesNotOfferAnHTMLDocument(t *testing.T) {
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte("<!doctype html><h1>storage failure</h1>"))
	}))
	defer server.Close()
	if result := inspectDownloadSource(context.Background(), server.URL+"/error.png"); result.URL != "" {
		t.Fatal("HTML error page was offered as a native media download")
	}
}

func TestProxyPreservesPermanentSourceFailureWithoutRetrying(t *testing.T) {
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	manager := session.NewManager("01234567890123456789012345678901", false)
	cookie, err := manager.NewCookie("download-test-user", "member")
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []int{http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusUnavailableForLegalReasons} {
		calls := 0
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls++
			w.WriteHeader(status)
		}))
		request := httptest.NewRequest(http.MethodGet, "/api/app/proxy-media?url="+url.QueryEscape(server.URL+"/image.png"), nil)
		request.AddCookie(cookie)
		response := httptest.NewRecorder()
		proxyMediaHandler(manager, nil)(response, request)
		server.Close()
		if response.Code != status || response.Header().Get("X-Media-Source-Status") == "" || calls != 1 {
			t.Fatalf("permanent source failure hidden or retried: status=%d calls=%d", response.Code, calls)
		}
	}
}

func TestDownloadLinksRequireAuthenticationAndRejectPrivateTargets(t *testing.T) {
	manager := session.NewManager("01234567890123456789012345678901", false)
	handler := downloadLinkHandler(manager, nil)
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

func TestUnownedPrivateMediaFailsWithoutAProxyRetry(t *testing.T) {
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "0")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("unowned private target was contacted")
	}))
	defer server.Close()
	if result := inspectDownloadSource(context.Background(), server.URL+"/image.png"); result.SourceStatus != http.StatusBadRequest || result.URL != "" {
		t.Fatal("blocked address was not reported as a permanent configuration failure")
	}
	manager := session.NewManager("01234567890123456789012345678901", false)
	cookie, err := manager.NewCookie("download-test-user", "member")
	if err != nil {
		t.Fatal(err)
	}
	target := strings.Replace(server.URL, "127.0.0.1", "localhost", 1) + "/image.png"
	request := httptest.NewRequest(http.MethodGet, "/api/app/proxy-media?url="+url.QueryEscape(target), nil)
	request.AddCookie(cookie)
	response := httptest.NewRecorder()
	proxyMediaHandler(manager, nil)(response, request)
	if response.Code != http.StatusBadRequest || response.Header().Get("X-Media-Source-Status") != "400" {
		t.Fatal("blocked private address was disguised as a retryable backend failure")
	}
}

func TestDownloadKeepsCachedOriginalAvailableWhenCloudIsBlocked(t *testing.T) {
	manager := session.NewManager("01234567890123456789012345678901", false)
	cookie, err := manager.NewCookie("download-test-user", "member")
	if err != nil {
		t.Fatal(err)
	}
	cache := &mediaCache{dir: t.TempDir(), maxSize: 1024}
	target := "https://bucket.example/old.png"
	body, meta := cache.paths(target)
	if err := os.WriteFile(body, []byte("original cached bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(meta, []byte("image/png"), 0o600); err != nil {
		t.Fatal(err)
	}
	probes := 0
	handler := downloadLinkHandlerWithProbe(manager, cache, func(context.Context, string) downloadLinkData {
		probes++
		return downloadLinkData{SourceStatus: http.StatusUnavailableForLegalReasons}
	})
	request := httptest.NewRequest(http.MethodGet, "/api/app/download-link?url="+url.QueryEscape(target), nil)
	request.AddCookie(cookie)
	response := httptest.NewRecorder()
	handler(response, request)
	var result struct {
		Data downloadLinkData `json:"data"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || probes != 0 || result.Data.URL != "" || result.Data.SourceStatus != 0 {
		t.Fatal("upstream outage prevented a cached original from using the proxy")
	}
}
