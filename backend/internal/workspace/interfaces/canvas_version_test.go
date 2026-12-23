package interfaces

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"ccy-canvas/backend/internal/canvassync"
	"ccy-canvas/backend/internal/platform/authn"
	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/platform/httpapi"
	"ccy-canvas/backend/internal/platform/session"
	"ccy-canvas/backend/internal/workspace/infrastructure"
)

type versionAPI struct {
	router   *chi.Mux
	sessions session.Manager
}

func newVersionAPI(repo *infrastructure.Repository, bus *canvassync.Bus) versionAPI {
	r := chi.NewMux()
	api := httpapi.New(r)
	manager := session.NewManager("01234567890123456789012345678901", false)
	api.UseMiddleware(authn.Middleware(api, manager))
	NewHandler(repo).WithCanvasBus(bus).RegisterRoutes(api)
	return versionAPI{r, manager}
}

func (api versionAPI) request(t *testing.T, uid, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	cookie, err := api.sessions.NewCookie(uid, "member")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(method, "/api/app/"+path, strings.NewReader(body))
	req.AddCookie(cookie)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	api.router.ServeHTTP(rec, req)
	return rec
}

func TestLegacyVersionRequestsFailClosed(t *testing.T) {
	// No repository: these requests must be rejected before touching storage.
	api := newVersionAPI(nil, nil)
	id := uuid.NewString()
	for _, tc := range []struct{ path, body string }{
		{"projects/" + id + "/versions", `{"label":"old"}`},
		{"versions/" + id + "/restore", ""},
		{"versions/" + id + "/restore", `{"project_id":"` + id + `"}`},
	} {
		response := api.request(t, id, http.MethodPost, tc.path, tc.body)
		if response.Code != http.StatusConflict {
			t.Fatalf("legacy %s: %d %s", tc.path, response.Code, response.Body)
		}
	}
}

// Use real workspace migrations, but a unique search_path with no access
// through unqualified table names to the application schema.
func versionTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("CCY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set CCY_TEST_DATABASE_URL for isolated PostgreSQL tests")
	}
	ctx := t.Context()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := "canvas_versions_test_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, "CREATE TABLE users(id uuid PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	for _, migration := range []string{"003_projects_canvas.sql", "023_canvas_groups.sql", "027_project_collaboration.sql", "032_canvas_versions.sql"} {
		sql, err := os.ReadFile("../../../db/migrations/" + migration)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, string(sql)); err != nil {
			t.Fatal(err)
		}
	}
	return pool
}

func TestVersionRestoreTransaction(t *testing.T) {
	pool := versionTestDB(t)
	ctx := t.Context()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	owner, editor, visitor := uuid.NewString(), uuid.NewString(), uuid.NewString()
	project, other := uuid.NewString(), uuid.NewString()
	exec("INSERT INTO users VALUES ($1), ($2), ($3)", owner, editor, visitor)
	exec("INSERT INTO projects(id,owner_id,is_collaborative) VALUES ($1,$3,true), ($2,$3,false)", project, other, owner)
	exec("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'collaborator'), ($1,$3,'visitor')", project, editor, visitor)
	bus := canvassync.NewBus()
	sub, unsubscribe := bus.Subscribe(project)
	defer unsubscribe()
	api := newVersionAPI(infrastructure.NewRepository(sqlc.New(pool)), bus)
	call := func(uid, method, path, body string, want int) SaveVersionResult {
		t.Helper()
		rec := api.request(t, uid, method, path, body)
		if rec.Code != want {
			t.Fatalf("%s %s: got %d %s, want %d", method, path, rec.Code, rec.Body, want)
		}
		var response struct {
			Data SaveVersionResult `json:"data"`
		}
		if want < 300 {
			if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
		}
		return response.Data
	}
	assertHint := func(uid string, version int32) {
		t.Helper()
		select {
		case ev := <-sub.Events():
			if ev.UID != uid || ev.Version != version || ev.Ops != nil || ev.TS == 0 {
				t.Fatalf("unexpected revision notification %+v", ev)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("missing committed revision notification")
		}
	}
	canvas := "projects/" + project + "/canvas"
	versions := "projects/" + project + "/versions"
	empty := call(owner, "POST", versions, `{"label":"empty","expected_version":0}`, 201)
	if empty.ID == "" || empty.Version != 0 {
		t.Fatalf("empty version = %+v", empty)
	}
	first := `{"nodes":[1],"edges":[2],"groups":[3],"expected_version":0}`
	call(owner, "PUT", canvas, first, 200)
	assertHint(owner, 1)
	saved := call(editor, "POST", versions, `{"label":"first","expected_version":1}`, 201)
	if saved.ID == "" || saved.Version != 1 {
		t.Fatalf("saved version = %+v", saved)
	}
	call(editor, "PUT", canvas, `{"nodes":[4],"edges":[5],"groups":[6],"expected_version":1}`, 200)
	assertHint(editor, 2)
	restore := "versions/" + saved.ID + "/restore"
	body := fmt.Sprintf(`{"project_id":%q,"expected_version":2}`, project)
	call(visitor, "POST", versions, `{"label":"denied","expected_version":2}`, 403)
	call(visitor, "POST", restore, body, 403)
	call(uuid.NewString(), "POST", restore, body, 403)
	call(owner, "POST", restore, fmt.Sprintf(`{"project_id":%q,"expected_version":0}`, other), 404)
	call(editor, "POST", restore, fmt.Sprintf(`{"project_id":%q,"expected_version":1}`, project), 409)
	call(editor, "POST", versions, `{"label":"stale","expected_version":1}`, 409)
	assertIntact := func() {
		t.Helper()
		var ok bool
		err := pool.QueryRow(ctx, `SELECT version=2 AND nodes='[4]' AND edges='[5]' AND groups='[6]'
			AND (SELECT count(*) FROM canvas_versions)=2 FROM canvas_snapshots WHERE project_id=$1`, project).Scan(&ok)
		if err != nil || !ok || len(sub.Events()) != 0 {
			t.Fatalf("failed restore changed canvas, history, or event stream: %v", err)
		}
	}
	assertIntact()
	// Fail both sides of the transaction independently. A failed backup
	// leaves the live canvas untouched, a failed restore leaves no backup.
	for _, constraint := range []struct{ table, check string }{
		{"canvas_versions", "label <> '恢复前自动备份'"},
		{"canvas_snapshots", "version < 3"},
	} {
		exec("ALTER TABLE " + constraint.table + " ADD CONSTRAINT fail_write CHECK (" + constraint.check + ")")
		call(editor, "POST", restore, body, 500)
		exec("ALTER TABLE " + constraint.table + " DROP CONSTRAINT fail_write")
		assertIntact()
	}
	result := call(editor, "POST", restore, body, 200)
	assertHint(editor, 3)
	var ok bool
	err := pool.QueryRow(ctx, `SELECT s.version=3 AND s.nodes='[1]' AND s.edges='[2]' AND s.groups='[3]'
		AND v.nodes='[4]' AND v.edges='[5]' AND v.groups='[6]' AND v.created_by=$3
		FROM canvas_snapshots s JOIN canvas_versions v USING(project_id)
		WHERE s.project_id=$1 AND v.id=$2`, project, result.ID, editor).Scan(&ok)
	if err != nil || !ok || result.Version != 3 {
		t.Fatalf("restore or automatic backup mismatch: %+v, %v", result, err)
	}
	// Two editors restoring the same revision must produce one winner and
	// one conflict, with exactly one additional backup.
	body = fmt.Sprintf(`{"project_id":%q,"expected_version":3}`, project)
	results := make(chan int, 2)
	for _, uid := range []string{owner, editor} {
		go func() { results <- api.request(t, uid, "POST", restore, body).Code }()
	}
	a, b := <-results, <-results
	if !(a == 200 && b == 409 || b == 200 && a == 409) {
		t.Fatalf("concurrent restore responses = %d, %d", a, b)
	}
	err = pool.QueryRow(ctx, `SELECT version=4 AND (SELECT count(*) FROM canvas_versions)=4
		FROM canvas_snapshots WHERE project_id=$1`, project).Scan(&ok)
	if err != nil || !ok {
		t.Fatalf("concurrent restore changed version history: %v", err)
	}
}
