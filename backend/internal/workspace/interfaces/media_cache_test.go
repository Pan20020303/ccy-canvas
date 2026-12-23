package interfaces

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestCachedDownloadValidatorSurvivesLRUHits(t *testing.T) {
	cache := &mediaCache{dir: t.TempDir(), maxSize: 1024}
	path, err := cache.store("immutable-source", "video/mp4", strings.NewReader("abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	first := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/media", nil)
	request.Header.Set("Range", "bytes=0-1")
	serveCachedFile(first, request, path, "video/mp4")
	validator := first.Header().Get("ETag")
	if first.Code != 206 || validator == "" {
		t.Fatal("cached range must have a stable validator")
	}
	_, meta := cache.paths("immutable-source")
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(meta, old, old); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 3; i++ {
		if _, _, ok := cache.lookup("immutable-source"); !ok {
			t.Fatal("cache unexpectedly unavailable")
		}
	}
	after, err := os.Stat(path)
	if err != nil || !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("cache hit changed the immutable body's HTTP modification time")
	}
	second := httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/media", nil)
	request.Header.Set("Range", "bytes=2-4")
	request.Header.Set("If-Range", validator)
	serveCachedFile(second, request, path, "video/mp4")
	if second.Code != 206 || second.Body.String() != "cde" || second.Header().Get("ETag") != validator {
		t.Fatal("LRU hit turned a valid range into a complete or changed response")
	}
}
