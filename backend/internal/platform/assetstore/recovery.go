package assetstore

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/aliyun/alibabacloud-oss-go-sdk-v2/oss"
)

// Each staged generation is assigned a new UUID key. On retries look for
// that exact uploaded object before transferring it a second time.
func ExistingGeneratedURL(ctx context.Context, key, path string) string {
	key = cleanObjectKey(key)
	if !strings.HasPrefix(key, "generated/") {
		return ""
	}
	store, err := Default()
	if err != nil {
		return ""
	}
	var size int64
	var url string
	switch s := store.(type) {
	case localStore:
		info, err := os.Stat(filepath.Join(s.root, filepath.FromSlash(key)))
		if err != nil || !info.Mode().IsRegular() {
			return ""
		}
		size, url = info.Size(), "/uploads/"+key
	case cosStore:
		obj := key
		if s.keyPrefix != "" {
			obj = s.keyPrefix + "/" + key
		}
		head, err := s.client.Object.Head(ctx, obj, nil)
		if err != nil {
			return ""
		}
		size, url = head.ContentLength, s.PublicURL(key)
	case ossStore:
		obj, err := s.objectKey(key)
		if err != nil {
			return ""
		}
		head, err := s.client.HeadObject(ctx, &oss.HeadObjectRequest{Bucket: oss.Ptr(s.bucket), Key: oss.Ptr(obj)})
		if err != nil {
			return ""
		}
		size, url = head.ContentLength, s.PublicURL(key)
	default:
		return ""
	}
	if size <= 0 {
		return ""
	}
	if info, err := os.Stat(path); err == nil && info.Size() != size {
		return ""
	}
	return url
}
