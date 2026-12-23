package interfaces

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"ccy-canvas/backend/internal/modelcatalog/application"
)

func TestGenerationInputIdentity(t *testing.T) {
	user := pgtype.UUID{Bytes: uuid.New(), Valid: true}
	base := application.GenerateRequest{
		UserID: formatPgUUID(user), ProjectID: "a", NodeID: "node", RequestID: uuid.NewString(),
		ServiceType: "video", ProviderConfigID: "provider", Model: "model", Prompt: "prompt",
		ReferenceImages: []string{"first", "last"}, Parameters: map[string]any{"mode": "full", "scale": 2},
		Resolution: "720p", Duration: 5, OutputCount: 1,
	}
	identity := func(r application.GenerateRequest) string {
		t.Helper()
		input, err := newGenerationSubmission(user, r)
		if err != nil || !input.RequestID.Valid || input.InputKey == "" {
			t.Fatalf("invalid identity: %+v %v", input, err)
		}
		return input.InputKey
	}
	key := identity(base)
	legacy := base
	legacy.RequestID = "req-123-legacy"
	one, err := newGenerationSubmission(user, legacy)
	if err != nil {
		t.Fatal(err)
	}
	two, err := newGenerationSubmission(user, legacy)
	if err != nil || one.RequestID != two.RequestID {
		t.Fatal("legacy browser request ID lost on retry")
	}
	retry := base
	retry.RequestID, retry.GenerationLogID = uuid.NewString(), uuid.NewString()
	retry.CreditCost, retry.CreditScope, retry.CreditReserved = 10, "project", true
	retry.ReferenceVideos = []string{}
	retry.Parameters = map[string]any{"scale": 2.0, "mode": "full"}
	if identity(retry) != key {
		t.Fatal("equivalent input did not deduplicate")
	}
	for name, change := range map[string]func(*application.GenerateRequest){
		"user":              func(r *application.GenerateRequest) { r.UserID = "other" },
		"project":           func(r *application.GenerateRequest) { r.ProjectID = "b" },
		"provider":          func(r *application.GenerateRequest) { r.ProviderConfigID = "provider2" },
		"node":              func(r *application.GenerateRequest) { r.NodeID = "other" },
		"seed-zero":         func(r *application.GenerateRequest) { r.Seed = new(int) },
		"reference-order":   func(r *application.GenerateRequest) { r.ReferenceImages = []string{"last", "first"} },
		"reference-content": func(r *application.GenerateRequest) { r.ReferenceImages = []string{"first", "other"} },
		"resolution":        func(r *application.GenerateRequest) { r.Resolution = "1080p" },
		"duration":          func(r *application.GenerateRequest) { r.Duration = 10 },
		"parameters":        func(r *application.GenerateRequest) { r.Parameters = map[string]any{"mode": "fast", "scale": 2} },
		"count":             func(r *application.GenerateRequest) { r.OutputCount = 2 },
		"thinking":          func(r *application.GenerateRequest) { r.ThinkingMode = new(bool) },
	} {
		r := base
		change(&r)
		if identity(r) == key {
			t.Errorf("%s ignored in input key", name)
		}
	}
}
