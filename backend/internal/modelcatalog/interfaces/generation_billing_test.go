package interfaces

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	creditapp "ccy-canvas/backend/internal/credits/application"
	creditinfra "ccy-canvas/backend/internal/credits/infrastructure"
	"ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/modelcatalog/domain"
	modelinfra "ccy-canvas/backend/internal/modelcatalog/infrastructure"
	"ccy-canvas/backend/internal/platform/authn"
	"ccy-canvas/backend/internal/platform/crypto"
	"ccy-canvas/backend/internal/platform/database/sqlc"
	"ccy-canvas/backend/internal/platform/httpapi"
	"ccy-canvas/backend/internal/platform/session"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

type billingFixture struct {
	*pgxpool.Pool
	q                    *sqlc.Queries
	credits              creditinfra.Service
	user, project, owner pgtype.UUID
}

func billingID() pgtype.UUID { return pgtype.UUID{Bytes: uuid.New(), Valid: true} }

func newBillingFixture(t *testing.T) billingFixture {
	t.Helper()
	dsn := os.Getenv("CCY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set CCY_TEST_DATABASE_URL for isolated PostgreSQL tests")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := "generation_billing_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		admin.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer admin.Close()
		if !strings.HasPrefix(schema, "generation_billing_") || len(schema) != len("generation_billing_")+32 {
			t.Fatal("unsafe test schema")
		}
		if _, err := admin.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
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
	q := sqlc.New(pool)
	b := billingFixture{Pool: pool, q: q, credits: creditinfra.NewService(q, pool), user: billingID(), owner: billingID(), project: billingID()}
	b.exec(t, `CREATE TABLE projects (id uuid PRIMARY KEY,owner_id uuid,name text,is_collaborative bool);
CREATE TABLE project_members(project_id uuid,user_id uuid,role text)`)
	for _, file := range []string{"001_identity_credit", "005_generation_logs", "013_task_durability", "019_generation_asset_staging", "022_generation_result_urls", "035_project_credits", "057_transfer_started_at", "058_generation_credit_reservations"} {
		ddl, err := os.ReadFile("../../../db/migrations/" + file + ".sql")
		if err != nil {
			t.Fatal(err)
		}
		b.exec(t, strings.ReplaceAll(string(ddl), "CREATE EXTENSION IF NOT EXISTS pgcrypto;", ""))
	}
	b.exec(t, `INSERT INTO users (id,email,password_hash,name,role) VALUES ($1,'test@example.org','','test','member')`, b.user)
	b.exec(t, `INSERT INTO credit_accounts(user_id,daily_quota,current_balance) VALUES($1,0,10)`, b.user)
	b.exec(t, `INSERT INTO projects VALUES ($1,$2,'test',true)`, b.project, b.owner)
	b.exec(t, `INSERT INTO project_members VALUES($1,$2,'collaborator')`, b.project, b.user)
	b.exec(t, `INSERT INTO project_credit_accounts(project_id,current_balance,total_funded) VALUES($1,10,10)`, b.project)
	b.exec(t, `INSERT INTO project_credit_member_limits(project_id,user_id,quota,used) VALUES($1,$2,7,0)`, b.project, b.user)
	return b
}

func (b billingFixture) exec(t *testing.T, query string, args ...any) {
	t.Helper()
	if _, err := b.Exec(context.Background(), query, args...); err != nil {
		t.Fatal(err)
	}
}

func (b billingFixture) charge(projectID string) sqlc.GenerationCharge {
	svc := application.NewService(nil, nil).WithCredits(b.credits)
	return generationCharge(svc, application.GenerateRequest{UserID: b.user.String(), ProjectID: projectID, ServiceType: "video", Model: "mock", NodeID: "node"}, 7)
}

func (b billingFixture) input(projectID string) sqlc.GenerationSubmission {
	return sqlc.GenerationSubmission{RequestID: billingID(), GetInflightGenerationLogByNodeParams: sqlc.GetInflightGenerationLogByNodeParams{
		UserID: b.user, NodeID: "node", ProjectID: projectID, ServiceType: "video", Model: "mock", Prompt: "test", InputKey: "key",
	}}
}

func (b billingFixture) submit(in sqlc.GenerationSubmission) (pgtype.UUID, bool, error) {
	payload, _ := json.Marshal(map[string]string{"project_id": in.ProjectID})
	return b.q.CreateGenerationOnce(context.Background(), in, payload, true, b.charge(in.ProjectID))
}

func (b billingFixture) assert(t *testing.T, project bool, spent, logs, reserves, refunds int) {
	t.Helper()
	var personal, pool, used, consumed, n, receipts, debits, credits int
	err := b.QueryRow(context.Background(), `SELECT (SELECT current_balance FROM credit_accounts),
(SELECT current_balance FROM project_credit_accounts),(SELECT used FROM project_credit_member_limits),
(SELECT total_consumed FROM project_credit_accounts),(SELECT count(*) FROM generation_logs),
(SELECT count(*) FROM generation_credit_reservations),
count(*) FILTER(WHERE type='reserve'),count(*) FILTER(WHERE type='refund')
FROM (SELECT type FROM credit_ledger_entries WHERE generation_job_id IS NOT NULL
UNION ALL SELECT type FROM project_credit_ledger_entries WHERE generation_job_id IS NOT NULL) entries`).Scan(&personal, &pool, &used, &consumed, &n, &receipts, &debits, &credits)
	if err != nil {
		t.Fatal(err)
	}
	wantPersonal, wantPool := 10-spent, 10
	if project {
		wantPersonal, wantPool = 10, 10-spent
	}
	if personal != wantPersonal || pool != wantPool || used != 10-wantPool || consumed != used || n != logs || receipts != reserves || debits != reserves || credits != refunds {
		t.Fatalf("personal=%d pool=%d used=%d consumed=%d logs=%d receipts=%d reserves=%d refunds=%d", personal, pool, used, consumed, n, receipts, debits, credits)
	}
}

func TestGenerationBillingAccountSelection(t *testing.T) {
	b := newBillingFixture(t)
	in := b.input(b.project.String())
	rejected := func(want error) {
		t.Helper()
		if _, created, err := b.submit(in); created || !errors.Is(err, want) {
			t.Fatalf("wanted %v, got created=%v err=%v", want, created, err)
		}
		b.assert(t, true, 0, 0, 0, 0)
	}
	// A collaborative project must never fall back to personal credits.
	b.exec(t, "UPDATE project_credit_member_limits SET quota=6")
	rejected(creditapp.ErrMemberQuotaExceeded)
	b.exec(t, "UPDATE project_members SET role='visitor'")
	rejected(creditapp.ErrProjectCreditAccessDenied)
	b.exec(t, "UPDATE projects SET is_collaborative=false")
	rejected(creditapp.ErrProjectCreditAccessDenied)
	b.exec(t, "UPDATE projects SET owner_id=$1", b.user)
	b.exec(t, "UPDATE credit_accounts SET status='disabled'")
	rejected(creditapp.ErrInsufficientCredits)
	b.exec(t, "UPDATE credit_accounts SET status='active'")
	id, created, err := b.submit(in)
	if err != nil || !created {
		t.Fatal(created, err)
	}
	b.assert(t, false, 7, 1, 1, 0)
	// Settle against the original account even after the project mode changes.
	b.exec(t, "UPDATE projects SET is_collaborative=true")
	if _, err := b.q.MarkGenerationLogFailed(context.Background(), id, "failed", 100); err != nil {
		t.Fatal(err)
	}
	b.assert(t, false, 0, 1, 1, 1)
}

func TestGenerationBillingTransaction(t *testing.T) {
	for _, project := range []bool{false, true} {
		t.Run(fmt.Sprintf("project=%v", project), func(t *testing.T) {
			b := newBillingFixture(t)
			ctx := context.Background()
			pid := ""
			if project {
				pid = b.project.String()
			}
			in := b.input(pid)
			b.exec(t, "ALTER TABLE generation_logs ADD CONSTRAINT fail_insert CHECK (false)")
			if _, _, err := b.submit(in); err == nil {
				t.Fatal("forced failure between reserve and insert was ignored")
			}
			b.assert(t, project, 0, 0, 0, 0)
			b.exec(t, "ALTER TABLE generation_logs DROP CONSTRAINT fail_insert")
			id, created, err := b.submit(in)
			if err != nil || !created {
				t.Fatal(created, err)
			}
			b.assert(t, project, 7, 1, 1, 0)
			if project {
				if _, _, err := b.credits.DeleteProjectAndRefundCredits(ctx, b.owner.String(), pid); !errors.Is(err, creditapp.ErrProjectCreditsPending) {
					t.Fatal("deletion allowed while refund pending", err)
				}
			}
			other := in
			other.RequestID, other.InputKey = billingID(), "different"
			if _, _, err = b.submit(other); err == nil {
				t.Fatal("insufficient balance was ignored")
			}
			b.assert(t, project, 7, 1, 1, 0)
			table := "credit_ledger_entries"
			if project {
				table = "project_credit_ledger_entries"
			}
			b.exec(t, "ALTER TABLE "+table+" ADD CONSTRAINT fail_refund CHECK(type<>'refund')")
			if _, err = b.q.MarkGenerationLogFailed(ctx, id, "failed", 123); err == nil {
				t.Fatal("refund ledger failure did not roll back")
			}
			b.assert(t, project, 7, 1, 1, 0)
			b.exec(t, "ALTER TABLE "+table+" DROP CONSTRAINT fail_refund")
			if err = b.q.MarkGenerationLogAsynqTaskID(ctx, id, "queue-id"); err != nil {
				t.Fatal(err)
			}
			start := make(chan struct{})
			var wg sync.WaitGroup
			for i := 0; i < 12; i++ {
				wg.Add(1)
				go func(i int) {
					defer wg.Done()
					<-start
					var e error
					switch i % 3 {
					case 0:
						_, e = b.q.MarkGenerationLogFailed(ctx, id, "failed", 123)
					case 1:
						_, e = b.q.MarkGenerationLogTimedOut(ctx, id, "abandoned")
					case 2:
						_, e = b.q.CancelQueuedTaskForUser(ctx, id, b.user)
					}
					if e != nil {
						t.Error(e)
					}
				}(i)
			}
			close(start)
			wg.Wait()
			b.assert(t, project, 0, 1, 1, 1)
			if err = b.q.UpdateGenerationLogResult(ctx, sqlc.UpdateGenerationLogResultParams{ID: id, Status: "success", ResultUrl: "late"}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatal("late success overwrote refund", err)
			}
			if replay, created, err := b.submit(in); err != nil || created || replay != id {
				t.Fatal("terminal replay", replay, created, err)
			}
			b.assert(t, project, 0, 1, 1, 1)
		})
	}
}

type billingQueue struct {
	calls      atomic.Int32
	deliveries chan TaskGenerationPayload
}

func (*billingQueue) Enabled() bool { return true }
func (q *billingQueue) Enqueue(_ context.Context, p TaskGenerationPayload) (string, error) {
	q.calls.Add(1)
	q.deliveries <- p
	return "mock-id", nil
}

func TestGenerationBillingConcurrentHTTP(t *testing.T) {
	b := newBillingFixture(t)
	t.Setenv("CCY_ALLOW_INTERNAL_FETCH", "1")
	var upstreamCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()
	key := []byte("01234567890123456789012345678901")
	token, err := crypto.Encrypt(key, "offline")
	if err != nil {
		t.Fatal(err)
	}
	repo := &hopBasePreflightRepo{Repository: modelinfra.NewRepository(b.q), config: domain.ProviderConfig{ID: "p", BaseURL: upstream.URL, ServiceType: "text", Status: "enabled", ModelList: []string{"test"}, EncryptedAPIKey: token, ParameterSchema: json.RawMessage(`{"credit_cost":7}`)}}
	svc := application.NewService(repo, key).WithCredits(b.credits)
	queue := &billingQueue{deliveries: make(chan TaskGenerationPayload, 12)}
	r := chi.NewMux()
	api := httpapi.New(r)
	sessions := session.NewManager(strings.Repeat("s", 32), false)
	api.UseMiddleware(authn.Middleware(api, sessions))
	NewHandler(svc, b.q).WithTasks(queue).RegisterRoutes(api)
	cookie, err := sessions.NewCookie(b.user.String(), "member")
	if err != nil {
		t.Fatal(err)
	}
	const n = 12
	ids := make([]string, n)
	for i := range ids {
		ids[i] = uuid.NewString()
		if i%2 == 0 {
			ids[i] = ids[0]
		}
	}
	start := make(chan struct{})
	var wg sync.WaitGroup
	for _, rid := range ids {
		wg.Add(1)
		go func(rid string) {
			defer wg.Done()
			req := httptest.NewRequest("POST", "/api/app/generate", strings.NewReader(fmt.Sprintf(`{"request_id":%q,"service_type":"text","model":"test","node_id":"node","prompt":"prompt"}`, rid)))
			req.AddCookie(cookie)
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			<-start
			r.ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Errorf("status=%d response=%s", w.Code, w.Body.String())
			}
		}(rid)
	}
	close(start)
	wg.Wait()
	b.assert(t, false, 7, 1, 1, 0)
	if queue.calls.Load() != 1 {
		t.Fatalf("expected one paid dispatch, got %d", queue.calls.Load())
	}
	var id pgtype.UUID
	ctx := context.Background()
	if err = b.QueryRow(ctx, "SELECT id FROM generation_logs").Scan(&id); err != nil {
		t.Fatal(err)
	}
	task := <-queue.deliveries
	if task.LogID != id.String() {
		t.Fatal("wrong job dispatched")
	}
	row, err := b.q.LoadGenerationLogPayload(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	var req application.GenerateRequest
	if err = json.Unmarshal(row.RequestPayload, &req); err != nil {
		t.Fatal(err)
	}
	req.GenerationLogID = task.LogID
	if ok, err := b.q.ClaimGenerationExecution(ctx, id, false); err != nil || !ok {
		t.Fatal(err)
	}
	out, err := svc.GenerateInline(ctx, req)
	if err != nil || out == nil || out.Content != "ok" || upstreamCalls.Load() != 1 {
		t.Fatalf("upstream result=%v calls=%d err=%v", out, upstreamCalls.Load(), err)
	}
	var status string
	if err = b.QueryRow(ctx, "SELECT status FROM generation_credit_reservations WHERE id=$1", id).Scan(&status); err != nil || status != "charged" {
		t.Fatal("missing settlement", err, status)
	}
	for _, rid := range ids {
		req := httptest.NewRequest("POST", "/api/app/generate", strings.NewReader(fmt.Sprintf(`{"request_id":%q,"service_type":"text","model":"test","node_id":"node","prompt":"prompt"}`, rid)))
		req.AddCookie(cookie)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), id.String()) || queue.calls.Load() != 1 {
			t.Fatalf("retry lost task identity, status=%d body=%s", w.Code, w.Body.String())
		}
	}
	if n, err := b.q.MarkGenerationLogTimedOut(ctx, id, "late timeout"); n != 0 || err != nil {
		t.Fatal("refunded completed task", n, err)
	}
	b.assert(t, false, 7, 1, 1, 0)
}

func TestGenerationBillingReconciliation(t *testing.T) {
	b := newBillingFixture(t)
	ctx := context.Background()
	id, created, err := b.submit(b.input(""))
	if !created || err != nil {
		t.Fatal(err)
	}
	b.exec(t, "UPDATE generation_logs SET created_at=now()-interval '10 minutes' WHERE id=$1", id)
	stream, err := b.q.ReserveTextStream(ctx, b.user, b.project.String(), "stream", b.charge(b.project.String()), 15*time.Minute)
	if _, e := b.q.ReserveTextStream(ctx, b.user, b.project.String(), "stream", b.charge(b.project.String()), 15*time.Minute); !errors.Is(e, sqlc.ErrStreamAlreadySubmitted) {
		t.Fatal("duplicate stream reached billing", e)
	}
	if err != nil {
		t.Fatal(err)
	}
	b.exec(t, "UPDATE generation_credit_reservations SET stream_deadline=now()-interval '1 second' WHERE id=$1", stream)
	report, err := b.q.ReconcileGenerationCredits(ctx)
	if err != nil || report.Refunded != 2 {
		t.Fatal(report, err)
	}
	if ok, err := b.q.ClaimGenerationExecution(ctx, id, false); err != nil || ok {
		t.Fatal("expired queue job was executable", err)
	}
	if err = b.q.SettleTextStream(ctx, stream, true, "late"); err != nil {
		t.Fatal(err)
	}
	report, err = b.q.ReconcileGenerationCredits(ctx)
	if err != nil || report.Refunded != 0 {
		t.Fatal(report, err)
	}
	b.assert(t, false, 0, 1, 2, 2)
	id, created, err = b.submit(b.input(""))
	if err != nil || !created {
		t.Fatal(err)
	}
	b.exec(t, "UPDATE generation_logs SET status='error' WHERE id=$1", id)
	report, err = b.q.ReconcileGenerationCredits(ctx)
	if err != nil || len(report.Review) != 1 || report.Review[0] != id.String() {
		t.Fatal("unknown prior refund was not flagged", report, err)
	}
	b.assert(t, false, 7, 2, 3, 2)
}

type interruptedStream struct {
	*httptest.ResponseRecorder
	writes, failAt int
}

func (w *interruptedStream) Write(p []byte) (int, error) {
	w.writes++
	if w.writes == w.failAt {
		return 0, errors.New("connection closed")
	}
	return w.ResponseRecorder.Write(p)
}

func TestGenerationBillingStreamDisconnect(t *testing.T) {
	b := newBillingFixture(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"test\"},\"finish_reason\":\"stop\"}]}\n\n")
	}))
	defer upstream.Close()
	key := []byte("01234567890123456789012345678901")
	token, err := crypto.Encrypt(key, "offline")
	if err != nil {
		t.Fatal(err)
	}
	repo := &hopBasePreflightRepo{config: domain.ProviderConfig{ID: "p", BaseURL: upstream.URL, ServiceType: "text", Status: "enabled", ModelList: []string{"test"}, EncryptedAPIKey: token, ParameterSchema: json.RawMessage(`{"credit_cost":7}`)}}
	svc := application.NewService(repo, key).WithCredits(b.credits)
	sessions := session.NewManager(strings.Repeat("s", 32), false)
	rt := NewTextStreamRouter(svc, sessions, b.q)
	cookie, err := sessions.NewCookie(b.user.String(), "member")
	if err != nil {
		t.Fatal(err)
	}
	// Fail the first SSE comment, the token write, the terminal write, then succeed.
	for i, failAt := range []int{1, 2, 3, 0} {
		req := httptest.NewRequest("POST", "/api/app/text/stream", strings.NewReader(`{"model":"test","prompt":"hello"}`))
		req.AddCookie(cookie)
		w := &interruptedStream{ResponseRecorder: httptest.NewRecorder(), failAt: failAt}
		rt.handleStream(w, req)
		if w.Code != 200 {
			t.Fatalf("stream status %d %s", w.Code, w.Body.String())
		}
		if failAt != 0 {
			b.assert(t, false, 0, 0, i+1, i+1)
		} else {
			b.assert(t, false, 7, 0, 4, 3)
		}
	}
	if calls.Load() != 3 {
		t.Fatalf("unexpected stream submits %d", calls.Load())
	}
}

func TestGenerationBillingEnqueueRaceAndLocalPreview(t *testing.T) {
	b := newBillingFixture(t)
	ctx := context.Background()
	id, created, err := b.submit(b.input(""))
	if err != nil || !created {
		t.Fatal(err)
	}
	if ok, err := b.q.ClaimGenerationExecution(ctx, id, false); err != nil || !ok {
		t.Fatal(err)
	}
	if changed, err := b.q.FailUnclaimedGeneration(ctx, id, "ack lost"); err != nil || changed {
		t.Fatal("running task was refunded", err)
	}
	if err := b.q.MarkGenerationLogPersisting(ctx, sqlc.MarkGenerationLogPersistingParams{ID: id, StagingUrl: "/uploads/proof.png", StagingPath: "proof.png", CosKey: "key"}); err != nil {
		t.Fatal(err)
	}
	if err := b.q.MarkGenerationLogAssetFailed(ctx, id, "cos_failed", "kept preview"); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := b.QueryRow(ctx, "SELECT status FROM generation_credit_reservations WHERE id=$1", id).Scan(&state); err != nil || state != "charged" {
		t.Fatal("local preview settlement", state, err)
	}
	b.assert(t, false, 7, 1, 1, 0)
}

func TestGenerationBillingLegacyPayload(t *testing.T) {
	b := newBillingFixture(t)
	ctx := context.Background()
	for _, proof := range []bool{false, true} {
		id := billingID()
		if proof {
			b.exec(t, "UPDATE credit_accounts SET current_balance=current_balance-7")
		}
		b.exec(t, `INSERT INTO generation_logs(id,user_id,service_type,model,status,request_payload)
VALUES($1,$2,'video','test','running',jsonb_build_object('CreditScope','personal','CreditCost',7,'credit_reserved',$3::bool))`, id, b.user, proof)
		for i := 0; i < 2; i++ {
			if _, err := b.q.MarkGenerationLogTimedOut(ctx, id, "abandoned"); err != nil {
				t.Fatal(err)
			}
		}
	}
	b.assert(t, false, 0, 2, 0, 1)
}
