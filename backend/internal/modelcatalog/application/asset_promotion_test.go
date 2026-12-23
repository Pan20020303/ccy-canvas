package application

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"ccy-canvas/backend/internal/platform/assetstore"
)

type retryAssetRepo struct {
	fakeRepository
	writes int
}

func (r *retryAssetRepo) MarkGenerationLogAssetReady(context.Context, string, string, int32) error {
	r.writes++
	if r.writes == 1 {
		return errors.New("db down after upload")
	}
	return nil
}

func testTransferStore(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	t.Setenv("UPLOAD_DIR", root)
	original, err := assetstore.Default()
	if err != nil {
		t.Fatal(err)
	}
	local, err := assetstore.Build(assetstore.Config{Backend: "local"})
	if err != nil {
		t.Fatal(err)
	}
	assetstore.Activate(local, nil)
	t.Cleanup(func() { assetstore.Activate(original, nil) })
	return root
}

func TestPromoteRetainsFileUntilCommitAndResumesExistingObject(t *testing.T) {
	root := testTransferStore(t)
	repo := &retryAssetRepo{}
	bus := NewTaskEventBus()
	sub, stop := bus.Subscribe("user")
	defer stop()
	svc := NewService(repo, nil).WithEventBus(bus)
	path := filepath.Join(root, "source.png")
	if err := os.WriteFile(path, []byte("mock-image"), 0600); err != nil {
		t.Fatal(err)
	}
	p := AssetPersistPayload{UserID: "user", ProjectID: "project", LogID: "task", ServiceType: "image", StagingPath: path, StagingURL: "/uploads/source.png", COSKey: "generated/unique.png"}
	if err := svc.PromoteStagedAssetForLog(context.Background(), p); err == nil {
		t.Fatal("missing db error")
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("premature deletion", err)
	}
	select {
	case <-sub.Events():
		t.Fatal("published before commit")
	default:
	}
	final := filepath.Join(root, "generated", "unique.png")
	then := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(final, then, then); err != nil {
		t.Fatal(err)
	}
	p.Retry = true
	if err := svc.PromoteStagedAssetForLog(context.Background(), p); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(final); err != nil || !info.ModTime().Equal(then) {
		t.Fatal("already uploaded object was rewritten", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("staging file not cleaned", err)
	}
	select {
	case e := <-sub.Events():
		if e.ProjectID != p.ProjectID || e.Status != "success" {
			t.Fatal(e)
		}
	case <-time.After(time.Second):
		t.Fatal("missing event")
	}
}

func TestBatchPreviewArrivesBeforeSlowFirstResult(t *testing.T) {
	testTransferStore(t)
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	unblock := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-unblock:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("\x89PNG\r\n\x1a\nimage"))
	}))
	defer server.Close()
	bus := NewTaskEventBus()
	sub, stop := bus.Subscribe("user")
	defer stop()
	svc := NewService(&fakeRepository{}, nil).WithEventBus(bus)
	urls := []string{server.URL + "/slow.png", "/uploads/b.png", "/uploads/c.png", "/uploads/d.png"}
	r := &GenerateResult{Type: "url", Content: urls[0], ContentList: urls}
	req := GenerateRequest{GenerationLogID: "log", ProjectID: "project", UserID: "user", ServiceType: "image", Model: "midjourney-v8-2"}
	done := make(chan error, 1)
	go func() {
		_, err := svc.persistGeneratedAssetForResult(context.Background(), req, r, time.Now(), candidateChannel{})
		done <- err
	}()
	select {
	case preview := <-sub.Events():
		if preview.Status != "persisting" || preview.ProjectID != req.ProjectID || preview.ResultURL == "" ||
			len(preview.ResultIndices) != 1 || preview.ResultIndices[0] <= 0 || preview.ResultIndices[0] >= len(urls) ||
			urls[preview.ResultIndices[0]] != preview.ResultURL {
			t.Errorf("bad preview %+v", preview)
		}
	case <-time.After(2 * time.Second):
		t.Error("slow first request blocked all previews")
	}
	close(unblock)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(r.ResultIndices, []int{0, 1, 2, 3}) || len(r.ContentList) != 4 || !reflect.DeepEqual(r.ContentList[1:], urls[1:]) || r.Content != r.ContentList[0] {
		t.Fatal(r.ContentList)
	}
}
