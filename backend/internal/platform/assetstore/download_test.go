package assetstore

import (
	"context"
	"mime"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestDirectDownloadSignsOwnedStoresAndPreservesOriginalExtension(t *testing.T) {
	resetStoresForTest()
	t.Cleanup(resetStoresForTest)
	t.Setenv("STORAGE_BACKEND", "oss")
	t.Setenv("OSS_BUCKET", "current-assets")
	t.Setenv("OSS_REGION", "cn-beijing")
	t.Setenv("OSS_ACCESS_KEY_ID", "current-key-id")
	t.Setenv("OSS_ACCESS_KEY_SECRET", "current-key-secret")
	t.Setenv("COS_BUCKET", "legacy-assets-123456")
	t.Setenv("COS_REGION", "ap-beijing")
	t.Setenv("COS_SECRET_ID", "legacy-secret-id")
	t.Setenv("COS_SECRET_KEY", "legacy-secret-key")
	t.Setenv("COS_PUBLIC_BASE_URL", "https://legacy-assets-123456.cos.ap-beijing.myqcloud.com")
	for _, raw := range []string{
		"https://current-assets.oss-cn-beijing.aliyuncs.com/generated/video.webm",
		"https://legacy-assets-123456.cos.ap-beijing.myqcloud.com/generated/video.webm",
	} {
		signed, err := PresignDownload(context.Background(), raw, "我的视频.mp4", 15*time.Minute)
		if err != nil || signed == "" {
			t.Fatalf("could not sign owned download: %v", err)
		}
		parsed, err := url.Parse(signed)
		if err != nil {
			t.Fatal(err)
		}
		disposition, params, err := mime.ParseMediaType(parsed.Query().Get("response-content-disposition"))
		if err != nil || disposition != "attachment" || params["filename"] != "我的视频.webm" {
			t.Fatalf("incorrect original download name: %s %v %v", disposition, params, err)
		}
		if !strings.Contains(parsed.RawQuery, "sign") {
			t.Fatal("download URL is not signed")
		}
	}
	for _, raw := range []string{"https://unrelated.example/video.webm", "https://current-assets.oss-cn-beijing.aliyuncs.com.evil.example/video.webm"} {
		signed, err := PresignDownload(context.Background(), raw, "video.mp4", time.Minute)
		if err != nil || signed != "" {
			t.Fatal("must not authorize unrelated hosts")
		}
	}
}

func TestDownloadFilenameCannotInjectHeadersOrDirectories(t *testing.T) {
	value := downloadDisposition("https://bucket.example/video.mp4", "../中文\r\nX-Header: injected.webm")
	_, params, err := mime.ParseMediaType(value)
	if err != nil || strings.ContainsAny(value, "\r\n") || strings.ContainsAny(params["filename"], "/\\\r\n") || !strings.HasSuffix(params["filename"], ".mp4") {
		t.Fatalf("invalid download disposition: %q %v", value, err)
	}
}
