package interfaces

import (
	"errors"
	"net/http"
	"testing"

	"github.com/danielgtaylor/huma/v2"

	"ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/shared/apperror"
)

func TestToHTTPErrorMapsInvalidInputToBadRequest(t *testing.T) {
	err := toHTTPError(apperror.New(apperror.CodeInvalidInput, "bad input"))

	statusErr, ok := err.(huma.StatusError)
	if !ok {
		t.Fatalf("error type = %T, want huma.StatusError", err)
	}
	if statusErr.GetStatus() != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", statusErr.GetStatus(), http.StatusBadRequest)
	}
}

func TestToHTTPErrorMapsForbiddenToForbidden(t *testing.T) {
	err := toHTTPError(apperror.New(apperror.CodeForbidden, "forbidden"))

	statusErr, ok := err.(huma.StatusError)
	if !ok {
		t.Fatalf("error type = %T, want huma.StatusError", err)
	}
	if statusErr.GetStatus() != http.StatusForbidden {
		t.Fatalf("status = %d, want %d", statusErr.GetStatus(), http.StatusForbidden)
	}
}

type recordingFailureFinalizer struct {
	calls int
	req   application.GenerateRequest
	err   error
}

func (f *recordingFailureFinalizer) PublishEnqueueFailure(req application.GenerateRequest, err error) {
	f.calls++
	f.req = req
	f.err = err
}

func TestFinalizeQueuedEnqueueFailureAttachesPersistedLogID(t *testing.T) {
	finalizer := &recordingFailureFinalizer{}
	cause := errors.New("redis unavailable")
	b := newBillingFixture(t)
	id, created, err := b.submit(b.input(""))
	if err != nil || !created {
		t.Fatal(err)
	}
	req := application.GenerateRequest{UserID: b.user.String(), CreditCost: 7}
	if changed, err := finalizeQueuedEnqueueFailure(b.q, finalizer, req, id, cause); err != nil || !changed {
		t.Fatal(changed, err)
	}

	if finalizer.calls != 1 {
		t.Fatalf("PublishEnqueueFailure calls = %d, want 1", finalizer.calls)
	}
	if finalizer.req.GenerationLogID != id.String() {
		t.Fatalf("GenerationLogID = %q, want %s", finalizer.req.GenerationLogID, id.String())
	}
	if !errors.Is(finalizer.err, cause) {
		t.Fatalf("cause = %v, want %v", finalizer.err, cause)
	}
	b.assert(t, false, 0, 1, 1, 1)
}
