package interfaces

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"ccy-canvas/backend/internal/platform/assetstore"
	"ccy-canvas/backend/internal/platform/session"
	"ccy-canvas/backend/internal/shared/httpx"
	"ccy-canvas/backend/internal/shared/safehttp"
)

type downloadLinkData struct {
	URL          string `json:"url"`
	SourceStatus int    `json:"source_status,omitempty"`
}

// A valid signature does not establish that an object exists or its storage
// account is enabled. Probe a bounded range before handing control to a native
// browser download, where the application can no longer report upstream errors.
func inspectDownloadSource(ctx context.Context, signed string) downloadLinkData {
	if signed == "" {
		return downloadLinkData{}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, signed, nil)
	if err != nil {
		return downloadLinkData{}
	}
	request.Header.Set("Range", "bytes=0-511")
	request.Header.Set("User-Agent", "Mozilla/5.0 (compatible; CCYCanvasProxy/1.0)")
	response, err := safehttp.ClientForOwnedCloudURL(3*time.Second, signed).Do(request)
	if err != nil {
		if errors.Is(err, safehttp.ErrBlockedTarget) {
			return downloadLinkData{SourceStatus: http.StatusBadRequest}
		}
		return downloadLinkData{}
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusUnavailableForLegalReasons:
		return downloadLinkData{SourceStatus: response.StatusCode}
	case http.StatusOK, http.StatusPartialContent:
		contentType := response.Header.Get("Content-Type")
		if contentType == "" || strings.HasPrefix(contentType, "application/octet-stream") {
			contentType = sniffMediaType(signed)
			if contentType == "" {
				prefix, _ := io.ReadAll(io.LimitReader(response.Body, 512))
				contentType = http.DetectContentType(prefix)
			}
		}
		if strings.HasPrefix(contentType, "image/") || strings.HasPrefix(contentType, "video/") || strings.HasPrefix(contentType, "audio/") {
			return downloadLinkData{URL: signed}
		}
	}
	return downloadLinkData{}
}

func downloadLinkHandler(sm session.Manager, cache *mediaCache) http.HandlerFunc {
	return downloadLinkHandlerWithProbe(sm, cache, inspectDownloadSource)
}

func downloadLinkHandlerWithProbe(sm session.Manager, cache *mediaCache, probe func(context.Context, string) downloadLinkData) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		cookie, err := r.Cookie(session.CookieName)
		if err != nil || cookie.Value == "" {
			http.Error(w, "Authentication required", http.StatusUnauthorized)
			return
		}
		if _, err := sm.ParseContext(r.Context(), cookie.Value); err != nil {
			http.Error(w, "Invalid session", http.StatusUnauthorized)
			return
		}
		target, filename := r.URL.Query().Get("url"), r.URL.Query().Get("filename")
		if len(target) > 8192 || len(filename) > 1000 || safehttp.ValidatePublicURL(target) != nil {
			http.Error(w, "Invalid download parameters", http.StatusBadRequest)
			return
		}
		// A verified full local copy can remain readable after its cloud account
		// becomes unavailable. Preserve that download through the existing proxy
		// instead of rejecting it based only on the remote object's state.
		if cache != nil {
			if _, _, ok := cache.lookup(target); ok {
				httpx.WriteJSON(w, r, http.StatusOK, downloadLinkData{})
				return
			}
		}
		signed, err := assetstore.PresignDownload(r.Context(), target, filename, 15*time.Minute)
		if err != nil {
			http.Error(w, "Direct download unavailable", http.StatusBadGateway)
			return
		}
		if signed != "" {
			parsed, err := url.Parse(signed)
			if err != nil || parsed.Scheme != "https" || parsed.User != nil {
				signed = "" // legacy HTTP stores retain the secure application proxy
			}
		}
		httpx.WriteJSON(w, r, http.StatusOK, probe(r.Context(), signed))
	}
}
