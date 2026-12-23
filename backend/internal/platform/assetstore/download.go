package assetstore

import (
	"context"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/aliyun/alibabacloud-oss-go-sdk-v2/oss"
	"github.com/tencentyun/cos-go-sdk-v5"
)

// PresignDownload lets a browser save an owned object directly from storage,
// without funneling every byte through the application's small uplink. Unknown
// hosts return an empty URL so the authenticated streaming proxy remains usable.
func PresignDownload(ctx context.Context, rawURL, filename string, expiry time.Duration) (string, error) {
	for _, store := range configuredPresignStores() {
		if signer, ok := store.(interface {
			PresignDownload(context.Context, string, string, time.Duration) (string, error)
		}); ok {
			signed, err := signer.PresignDownload(ctx, rawURL, filename, expiry)
			if err != nil || signed != "" {
				return signed, err
			}
		}
	}
	return "", nil
}

func downloadObjectKey(base, rawURL string) string {
	if base == "" || !strings.HasPrefix(rawURL, base+"/") {
		return ""
	}
	key := strings.TrimPrefix(rawURL, base+"/")
	if index := strings.IndexAny(key, "?#"); index >= 0 {
		key = key[:index]
	}
	return key
}

func downloadDisposition(rawURL, filename string) string {
	filename = path.Base(strings.ReplaceAll(strings.TrimSpace(filename), "\\", "/"))
	if filename == "" || filename == "." || filename == "/" {
		filename = "download"
	}
	filename = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 || strings.ContainsRune("<>:\"|?*", r) {
			return '-'
		}
		return r
	}, filename)
	if len([]rune(filename)) > 180 {
		filename = string([]rune(filename)[:180])
	}
	if parsed, err := url.Parse(rawURL); err == nil {
		ext := strings.ToLower(path.Ext(parsed.Path))
		ct := mime.TypeByExtension(ext)
		if strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "video/") || strings.HasPrefix(ct, "audio/") {
			filename = strings.TrimSuffix(filename, path.Ext(filename)) + ext
		}
	}
	return mime.FormatMediaType("attachment", map[string]string{"filename": filename})
}

func (s cosStore) PresignDownload(ctx context.Context, rawURL, filename string, expiry time.Duration) (string, error) {
	key := downloadObjectKey(s.publicBase, rawURL)
	if key == "" {
		return "", nil
	}
	query := url.Values{"response-content-disposition": {downloadDisposition(rawURL, filename)}}
	signed, err := s.client.Object.GetPresignedURL(ctx, http.MethodGet, key, s.secretID, s.secretKey, expiry,
		&cos.PresignedURLOptions{Query: &query})
	if err != nil {
		return "", err
	}
	return signed.String(), nil
}

func (s ossStore) PresignDownload(ctx context.Context, rawURL, filename string, expiry time.Duration) (string, error) {
	key := downloadObjectKey(s.publicBase, rawURL)
	if key == "" {
		return "", nil
	}
	signed, err := s.client.Presign(ctx, &oss.GetObjectRequest{
		Bucket: oss.Ptr(s.bucket), Key: oss.Ptr(key),
		ResponseContentDisposition: oss.Ptr(downloadDisposition(rawURL, filename)),
	}, func(options *oss.PresignOptions) { options.Expires = expiry })
	if err != nil {
		return "", err
	}
	return signed.URL, nil
}
