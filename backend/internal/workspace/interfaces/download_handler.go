package interfaces

import (
	"net/http"
	"net/url"
	"time"

	"ccy-canvas/backend/internal/platform/assetstore"
	"ccy-canvas/backend/internal/platform/session"
	"ccy-canvas/backend/internal/shared/httpx"
	"ccy-canvas/backend/internal/shared/safehttp"
)

func downloadLinkHandler(sm session.Manager) http.HandlerFunc {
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
		httpx.WriteJSON(w, r, http.StatusOK, map[string]string{"url": signed})
	}
}
