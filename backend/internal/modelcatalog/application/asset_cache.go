package application

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ccy-canvas/backend/internal/platform/assetstore"
	"ccy-canvas/backend/internal/platform/stagetiming"
	"ccy-canvas/backend/internal/shared/safehttp"

	"github.com/google/uuid"
)

type StagedAsset struct {
	LocalPath   string
	StagingURL  string
	COSKey      string
	ContentType string
}

// PersistRemoteAsset keeps the legacy "give me a durable URL" contract while
// internally using the newer two-step path: stage locally, then promote to the
// configured asset store.
func PersistRemoteAsset(ctx context.Context, remoteURL string) (string, error) {
	staged, err := StageRemoteAsset(ctx, remoteURL)
	if err != nil {
		return remoteURL, err
	}
	if staged.LocalPath == "" {
		return staged.StagingURL, nil
	}
	storedURL, err := PromoteStagedAssetToStore(ctx, staged)
	if err != nil {
		return staged.StagingURL, err
	}
	return storedURL, nil
}

type remoteAssetAuth struct {
	providerBaseURL string
	bearerToken     string
}

// StageRemoteAsset downloads a provider result into a persistent local staging
// file under uploads/staging/..., so the paid generation is no longer dependent
// on the provider's expiring URL.
func StageRemoteAsset(ctx context.Context, remoteURL string) (StagedAsset, error) {
	return stageRemoteAsset(ctx, remoteURL, remoteAssetAuth{})
}

func StageRemoteAssetWithProviderAuth(ctx context.Context, remoteURL, providerBaseURL, apiKey string) (StagedAsset, error) {
	started := time.Now()
	asset, err := stageRemoteAsset(ctx, remoteURL, remoteAssetAuth{
		providerBaseURL: providerBaseURL,
		bearerToken:     apiKey,
	})
	stagetiming.Observe("asset_stage", time.Since(started), err)
	return asset, err
}

func stageRemoteAsset(ctx context.Context, remoteURL string, auth remoteAssetAuth) (StagedAsset, error) {
	trimmed := strings.TrimSpace(remoteURL)
	if trimmed == "" {
		return StagedAsset{StagingURL: remoteURL}, nil
	}
	if strings.HasPrefix(trimmed, "data:") {
		return stageDataURI(trimmed)
	}
	if strings.HasPrefix(trimmed, "blob:") ||
		strings.HasPrefix(trimmed, "/uploads/") ||
		(!strings.HasPrefix(trimmed, "http://") && !strings.HasPrefix(trimmed, "https://")) {
		return StagedAsset{StagingURL: remoteURL}, nil
	}
	// SSRF early-reject for obviously-internal targets (the safehttp dialer is
	// the authoritative check, but this fails fast and covers literal-IP urls).
	if err := safehttp.ValidatePublicURL(trimmed); err != nil {
		return StagedAsset{StagingURL: remoteURL}, err
	}

	// Download with retry (P0-3). This GET is idempotent, so retrying is safe —
	// unlike the paid submit POSTs. The COS/provider pipeline intermittently
	// drops connections (EOF), and a single-shot download turned each blip into
	// a permanently un-rehosted (expiring) asset. 4xx is NOT retried: an
	// auth/404 failure won't heal.
	var lastErr error
	attachedBearer := false
	for attempt := 1; attempt <= 3; attempt++ {
		if ctx.Err() != nil {
			return StagedAsset{StagingURL: remoteURL}, ctx.Err()
		}
		if attempt > 1 {
			select {
			case <-ctx.Done():
				return StagedAsset{StagingURL: remoteURL}, ctx.Err()
			case <-time.After(time.Duration(attempt-1) * time.Second):
			}
		}
		dlCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
		req, rerr := http.NewRequestWithContext(dlCtx, http.MethodGet, trimmed, nil)
		if rerr != nil {
			cancel()
			return StagedAsset{StagingURL: remoteURL}, rerr
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; CCYCanvasAssetCache/1.0)")
		req.Header.Set("Accept", "image/*,video/*,*/*;q=0.8")
		if auth.shouldAttachBearer(trimmed) {
			req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(auth.bearerToken))
			attachedBearer = true
		}
		r, derr := assetCacheHTTPClient.Do(req)
		if derr != nil {
			cancel()
			lastErr = derr
			continue // network-level failure (EOF/reset/timeout) — retry
		}
		if r.StatusCode >= 500 || r.StatusCode == http.StatusTooManyRequests {
			r.Body.Close()
			cancel()
			lastErr = fmt.Errorf("upstream host %s returned HTTP %d while staging asset (auth=%t)", safeURLHost(trimmed), r.StatusCode, attachedBearer)
			continue // server-side blip — retry
		}
		if r.StatusCode != http.StatusOK {
			r.Body.Close()
			cancel()
			return StagedAsset{StagingURL: remoteURL}, fmt.Errorf("upstream host %s returned HTTP %d while staging asset (auth=%t)", safeURLHost(trimmed), r.StatusCode, attachedBearer)
		}
		// Reading the body is part of the GET attempt too. Previously an EOF
		// after HTTP 200 escaped the retry loop and lost a completed video.
		ext := extensionFor(trimmed, r.Header.Get("Content-Type"))
		contentType := r.Header.Get("Content-Type")
		if contentType == "" {
			contentType = mime.TypeByExtension(ext)
		}
		staged, readErr := writeSizedAsset(r.Body, ext, contentType, r.ContentLength, maxGeneratedAssetBytes)
		r.Body.Close()
		cancel()
		if readErr == nil {
			return staged, nil
		}
		if !retryableAssetReadError(readErr) {
			return StagedAsset{StagingURL: remoteURL}, readErr
		}
		lastErr = readErr
	}
	return StagedAsset{StagingURL: remoteURL}, lastErr
}

func retryableAssetReadError(err error) bool {
	// Local disk/permission failures must not trigger another large download.
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return false
	}
	var timeout interface{ Timeout() bool }
	return errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) ||
		strings.Contains(strings.ToLower(err.Error()), "connection reset") || strings.Contains(strings.ToLower(err.Error()), "forcibly closed")
}

func safeURLHost(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || strings.TrimSpace(u.Host) == "" {
		return "unknown"
	}
	return strings.ToLower(u.Host)
}

func (a remoteAssetAuth) shouldAttachBearer(remoteURL string) bool {
	if strings.TrimSpace(a.bearerToken) == "" || strings.TrimSpace(a.providerBaseURL) == "" {
		return false
	}
	return assetURLMatchesProviderHost(remoteURL, a.providerBaseURL)
}

func assetURLMatchesProviderHost(remoteURL, providerBaseURL string) bool {
	asset, err := url.Parse(strings.TrimSpace(remoteURL))
	if err != nil {
		return false
	}
	provider, err := url.Parse(strings.TrimSpace(providerBaseURL))
	if err != nil {
		return false
	}
	assetHost := strings.ToLower(strings.TrimSpace(asset.Hostname()))
	providerHost := strings.ToLower(strings.TrimSpace(provider.Hostname()))
	if assetHost == "" || providerHost == "" {
		return false
	}
	hostMatches := assetHost == providerHost ||
		strings.HasSuffix(assetHost, "."+providerHost) ||
		knownProviderSiblingAssetHost(assetHost, providerHost)
	if !hostMatches {
		return false
	}
	providerPort := provider.Port()
	assetPort := asset.Port()
	if providerPort != "" {
		return assetPort == providerPort
	}
	return assetPort == "" || isDefaultURLPort(asset.Scheme, assetPort)
}

func knownProviderSiblingAssetHost(assetHost, providerHost string) bool {
	for _, domain := range []string{"relaybases.com"} {
		if hostWithinDomain(assetHost, domain) && hostWithinDomain(providerHost, domain) {
			return true
		}
	}
	return false
}

func hostWithinDomain(host, domain string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	domain = strings.ToLower(strings.TrimSpace(domain))
	return host == domain || strings.HasSuffix(host, "."+domain)
}

func isDefaultURLPort(scheme, port string) bool {
	switch strings.ToLower(strings.TrimSpace(scheme)) {
	case "http":
		return port == "80"
	case "https":
		return port == "443"
	default:
		return false
	}
}

func PromoteStagedAssetToStore(ctx context.Context, staged StagedAsset) (string, error) {
	url, err := uploadStagedAsset(ctx, staged)
	if err == nil && staged.LocalPath != "" && url != staged.StagingURL {
		_ = os.Remove(staged.LocalPath)
	}
	return url, err
}

func uploadStagedAsset(ctx context.Context, staged StagedAsset) (string, error) {
	if strings.TrimSpace(staged.LocalPath) == "" {
		return staged.StagingURL, nil
	}
	if strings.TrimSpace(staged.COSKey) == "" {
		return "", fmt.Errorf("missing object key for staged asset")
	}
	started := time.Now()
	url, err := assetstore.UploadFile(ctx, staged.COSKey, staged.LocalPath, staged.ContentType)
	stagetiming.Observe("asset_upload", time.Since(started), err)
	return url, err
}

func persistDataURI(uri string) (string, error) {
	staged, err := stageDataURI(uri)
	if err != nil {
		return uri, err
	}
	storedURL, err := PromoteStagedAssetToStore(context.Background(), staged)
	if err != nil {
		return staged.StagingURL, err
	}
	return storedURL, nil
}

func stageDataURI(uri string) (StagedAsset, error) {
	const prefix = "data:"
	if !strings.HasPrefix(uri, prefix) {
		return StagedAsset{StagingURL: uri}, fmt.Errorf("not a data URI")
	}
	commaIdx := strings.IndexByte(uri, ',')
	if commaIdx <= len(prefix) {
		return StagedAsset{StagingURL: uri}, fmt.Errorf("malformed data URI: missing payload")
	}
	header := uri[len(prefix):commaIdx]
	payload := uri[commaIdx+1:]
	mimeType := header
	isBase64 := false
	if idx := strings.IndexByte(header, ';'); idx >= 0 {
		mimeType = header[:idx]
		for _, attr := range strings.Split(header[idx+1:], ";") {
			if strings.EqualFold(strings.TrimSpace(attr), "base64") {
				isBase64 = true
			}
		}
	}

	var payloadBytes []byte
	if isBase64 {
		decoded, err := base64.StdEncoding.DecodeString(payload)
		if err != nil {
			decoded, err = base64.RawStdEncoding.DecodeString(payload)
			if err != nil {
				return StagedAsset{StagingURL: uri}, err
			}
		}
		payloadBytes = decoded
	} else {
		unescaped, err := url.QueryUnescape(payload)
		if err != nil {
			return StagedAsset{StagingURL: uri}, err
		}
		payloadBytes = []byte(unescaped)
	}
	if len(payloadBytes) == 0 {
		return StagedAsset{StagingURL: uri}, fmt.Errorf("decoded data URI was empty")
	}

	return writeStagedAsset(bytes.NewReader(payloadBytes), extensionFor("", mimeType), mimeType)
}

const maxGeneratedAssetBytes = 200 << 20

func writeStagedAsset(body io.Reader, ext, contentType string) (StagedAsset, error) {
	return writeSizedAsset(body, ext, contentType, -1, maxGeneratedAssetBytes)
}

func writeSizedAsset(body io.Reader, ext, contentType string, expected, maxBytes int64) (StagedAsset, error) {
	if expected > maxBytes {
		return StagedAsset{}, fmt.Errorf("asset exceeds %d byte limit", maxBytes)
	}
	dateDir := time.Now().Format("2006-01")
	filename := uuid.New().String() + ext
	rel := filepath.ToSlash(filepath.Join("staging", "generated", dateDir, filename))
	localPath := filepath.Join(uploadRoot(), filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(localPath), 0o755); err != nil {
		return StagedAsset{}, err
	}
	dst, err := os.Create(localPath)
	if err != nil {
		return StagedAsset{}, err
	}
	written, copyErr := io.Copy(dst, io.LimitReader(body, maxBytes+1))
	if copyErr == nil {
		switch {
		case written > maxBytes:
			copyErr = fmt.Errorf("asset exceeds %d byte limit", maxBytes)
		case expected >= 0 && written != expected:
			copyErr = io.ErrUnexpectedEOF
		}
	}
	closeErr := dst.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(localPath)
		if copyErr != nil {
			return StagedAsset{}, copyErr
		}
		return StagedAsset{}, closeErr
	}
	if written == 0 {
		_ = os.Remove(localPath)
		return StagedAsset{}, fmt.Errorf("asset body was empty")
	}
	if contentType == "" {
		contentType = mime.TypeByExtension(ext)
	}
	return StagedAsset{
		LocalPath:   localPath,
		StagingURL:  "/uploads/" + rel,
		COSKey:      fmt.Sprintf("generated/%s/%s", dateDir, filename),
		ContentType: contentType,
	}, nil
}

// validateGeneratedAsset prevents relay task JSON, HTML error pages and other
// non-media responses from being published as successful generated assets.
// A locally staged file is sniffed rather than trusting Content-Type alone,
// because several relays incorrectly return application/octet-stream.
func validateGeneratedAsset(staged StagedAsset, serviceType string) error {
	if strings.TrimSpace(staged.LocalPath) == "" {
		if strings.HasPrefix(strings.TrimSpace(staged.StagingURL), "/uploads/") {
			return nil
		}
		return fmt.Errorf("result was not staged to a readable local asset")
	}

	f, err := os.Open(staged.LocalPath)
	if err != nil {
		return fmt.Errorf("open staged asset: %w", err)
	}
	defer f.Close()

	buf := make([]byte, 512)
	n, readErr := f.Read(buf)
	if readErr != nil && readErr != io.EOF {
		return fmt.Errorf("inspect staged asset: %w", readErr)
	}
	if n == 0 {
		return fmt.Errorf("staged asset was empty")
	}
	sample := buf[:n]
	trimmed := bytes.TrimSpace(sample)
	if len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[' || trimmed[0] == '<') {
		return fmt.Errorf("relay returned JSON/HTML instead of generated media")
	}

	detected := strings.ToLower(strings.TrimSpace(http.DetectContentType(sample)))
	declared, _, _ := mime.ParseMediaType(staged.ContentType)
	declared = strings.ToLower(strings.TrimSpace(declared))
	ext := strings.ToLower(filepath.Ext(staged.LocalPath))

	switch strings.ToLower(strings.TrimSpace(serviceType)) {
	case "image":
		if strings.HasPrefix(detected, "image/") || strings.HasPrefix(declared, "image/") || (detected == "application/octet-stream" && isKnownMediaExtension(ext, ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif")) {
			return nil
		}
	case "video":
		if strings.HasPrefix(detected, "video/") || strings.HasPrefix(declared, "video/") || (detected == "application/octet-stream" && isKnownMediaExtension(ext, ".mp4", ".mov", ".webm", ".mkv", ".m4v")) {
			return nil
		}
	case "audio":
		if strings.HasPrefix(detected, "audio/") || strings.HasPrefix(declared, "audio/") || (detected == "application/octet-stream" && isKnownMediaExtension(ext, ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac")) {
			return nil
		}
	default:
		return nil
	}
	return fmt.Errorf("unexpected media type %q (declared %q)", detected, declared)
}

func isKnownMediaExtension(ext string, allowed ...string) bool {
	for _, candidate := range allowed {
		if ext == candidate {
			return true
		}
	}
	return false
}

func uploadRoot() string {
	root := strings.TrimSpace(os.Getenv("UPLOAD_DIR"))
	if root == "" {
		return "uploads"
	}
	return root
}

func extensionFor(urlStr, contentType string) string {
	if u, err := url.Parse(urlStr); err == nil {
		if ext := strings.ToLower(filepath.Ext(u.Path)); ext != "" && len(ext) <= 6 {
			return ext
		}
	}
	if contentType != "" {
		mt, _, _ := mime.ParseMediaType(contentType)
		switch mt {
		case "image/png":
			return ".png"
		case "image/jpeg":
			return ".jpg"
		case "image/webp":
			return ".webp"
		case "image/gif":
			return ".gif"
		case "video/mp4":
			return ".mp4"
		case "video/quicktime":
			return ".mov"
		case "video/webm":
			return ".webm"
		case "audio/mpeg":
			return ".mp3"
		case "audio/wav", "audio/x-wav":
			return ".wav"
		case "audio/ogg":
			return ".ogg"
		case "audio/aac":
			return ".aac"
		}
		if strings.HasPrefix(mt, "image/") {
			return ".img"
		}
		if strings.HasPrefix(mt, "video/") {
			return ".vid"
		}
		if strings.HasPrefix(mt, "audio/") {
			return ".aud"
		}
	}
	return ".bin"
}

// assetCacheHTTPClient re-hosts provider RESULT urls, which arrive verbatim in
// third-party relay responses and are therefore attacker-influenceable. It uses
// safehttp so the dialer rejects loopback/private/link-local/CGNAT IPs and
// re-validates every redirect hop — closing an SSRF-to-internal-metadata hole
// (a relay returning result_url=http://169.254.169.254/... would otherwise be
// fetched and staged under /uploads for readback). safehttp.Client already
// disables keep-alives, matching the prior EOF-avoidance intent.
var assetCacheHTTPClient = func() *http.Client {
	client := safehttp.Client(130 * time.Second)
	client.Transport.(*http.Transport).TLSHandshakeTimeout = 30 * time.Second
	return client
}()
