package plugin

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

type testCore struct {
	mu     sync.Mutex
	audits []coreAuditEvent
	topics []coreTopic
	purged []string
	srv    *httptest.Server
}

func newTestCore(t *testing.T) *testCore {
	t.Helper()
	c := &testCore{topics: []coreTopic{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/internal/v1/audit", func(w http.ResponseWriter, r *http.Request) {
		var ev coreAuditEvent
		if json.NewDecoder(r.Body).Decode(&ev) == nil {
			c.mu.Lock()
			c.audits = append(c.audits, ev)
			c.mu.Unlock()
		}
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("/internal/v1/projects/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case strings.HasSuffix(p, "/mount-conflicts"):
			_ = json.NewEncoder(w).Encode(map[string]any{"conflicts": []any{}})
		case strings.HasSuffix(p, "/topics") && r.Method == http.MethodGet:
			c.mu.Lock()
			defer c.mu.Unlock()
			_ = json.NewEncoder(w).Encode(c.topics)
		case strings.Contains(p, "/topics/") && r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		case strings.HasSuffix(p, "/topics") && r.Method == http.MethodPost:
			id := uuid.New()
			c.mu.Lock()
			c.topics = append(c.topics, coreTopic{ID: id, Title: "Topic"})
			c.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"conversationId": id})
		case strings.HasSuffix(p, "/file-state"):
			_ = json.NewEncoder(w).Encode(map[string]any{"projectId": uuid.Nil, "mountMode": "read_only", "mountStatus": "active", "files": []any{}})
		case strings.HasSuffix(p, "/purge") && r.Method == http.MethodDelete:
			c.mu.Lock()
			c.purged = append(c.purged, p)
			c.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	})
	mux.HandleFunc("/internal/v1/projects/storage-usage", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"bytesUsed": 4096})
	})
	mux.HandleFunc("/internal/v1/plugins/projects/users/emails", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			UserIDs []string `json:"userIds"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		emails := map[string]string{}
		for _, id := range in.UserIDs {
			emails[id] = "user@example.test"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"emails": emails})
	})
	c.srv = httptest.NewServer(mux)
	t.Cleanup(c.srv.Close)
	return c
}

func signTestToken(t *testing.T, key ed25519.PrivateKey, uid string) string {
	t.Helper()
	head := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"EdDSA","kid":"test"}`))
	payloadRaw, _ := json.Marshal(map[string]any{
		"sub": uid, "aud": "nabu:plugin:projects", "uid": uid,
		"exp": time.Now().Add(time.Hour).Unix(), "scope": []string{"user", "admin"},
	})
	payload := base64.RawURLEncoding.EncodeToString(payloadRaw)
	sig := ed25519.Sign(key, []byte(head+"."+payload))
	return head + "." + payload + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestProjectsEndToEndWithPostgres(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	if err := Migrate(ctx, dsn); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	core := newTestCore(t)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]any{{
			"kid": "test", "kty": "OKP", "crv": "Ed25519", "x": base64.RawURLEncoding.EncodeToString(pub),
		}}})
	}))
	defer jwks.Close()
	s := NewServer(Config{DatabaseURL: dsn, Version: "1.2.0", CoreURL: core.srv.URL, Secret: "secret", JWKSURL: jwks.URL}, mustPool(t, dsn))
	// Clean plugin tables so the test is repeatable against a shared test database.
	for _, table := range []string{"projects", "project_stats_daily"} {
		if _, err := s.pool.Exec(ctx, "DELETE FROM "+table); err != nil {
			t.Fatalf("clean %s: %v", table, err)
		}
	}
	if _, err := s.pool.Exec(ctx, `UPDATE project_settings SET max_projects=20, max_active_topics=10, mounting_enabled=true, full_access_enabled=false WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(s.Handler())
	defer api.Close()
	uid := uuid.New().String()
	tok := signTestToken(t, priv, uid)
	do := func(method, path string, body any, wantStatus int) []byte {
		t.Helper()
		var rd *bytes.Reader
		if body == nil {
			rd = bytes.NewReader(nil)
		} else {
			raw, _ := json.Marshal(body)
			rd = bytes.NewReader(raw)
		}
		req, _ := http.NewRequest(method, api.URL+path, rd)
		req.Header.Set("Authorization", "Bearer "+tok)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var raw bytes.Buffer
		_, _ = raw.ReadFrom(resp.Body)
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s %s: status %d, want %d; body %s", method, path, resp.StatusCode, wantStatus, raw.String())
		}
		return raw.Bytes()
	}

	raw := do(http.MethodGet, "/limits", nil, http.StatusOK)
	var limits map[string]any
	if err := json.Unmarshal(raw, &limits); err != nil {
		t.Fatal(err)
	}
	if limits["mountingEnabled"] != true || limits["fullAccessEnabled"] != false {
		t.Fatalf("limits flags = %v", limits)
	}
	raw = do(http.MethodPost, "/projects", map[string]any{"name": "  Квартальный отчёт  "}, http.StatusCreated)
	var project Project
	if err := json.Unmarshal(raw, &project); err != nil {
		t.Fatal(err)
	}
	if project.Name != "Квартальный отчёт" {
		t.Fatalf("name = %q", project.Name)
	}
	do(http.MethodPost, "/projects", map[string]any{"name": "квартальный отчёт"}, http.StatusConflict)
	raw = do(http.MethodPatch, "/projects/"+project.ID.String(), map[string]any{"name": "Итоги года", "instructions": "Отвечай кратко"}, http.StatusOK)
	if !strings.Contains(string(raw), `"instructionsSet":true`) {
		t.Fatalf("patch response: %s", raw)
	}
	raw = do(http.MethodPost, "/internal/v1/projects/names", map[string]any{"ids": []string{project.ID.String()}}, http.StatusOK)
	if !strings.Contains(string(raw), "Итоги года") {
		t.Fatalf("project names: %s", raw)
	}
	raw = do(http.MethodPost, "/projects/"+project.ID.String()+"/memory", map[string]any{"text": "Отчёт по релизу отправлен в пятницу"}, http.StatusCreated)
	var fact Fact
	if err := json.Unmarshal(raw, &fact); err != nil {
		t.Fatal(err)
	}
	raw = do(http.MethodGet, "/projects/"+project.ID.String()+"/memory?q="+url.QueryEscape("отчет релиз"), nil, http.StatusOK)
	var page FactPage
	if err := json.Unmarshal(raw, &page); err != nil || page.Total != 1 {
		t.Fatalf("search: %s err=%v", raw, err)
	}
	do(http.MethodPatch, "/projects/"+project.ID.String()+"/memory/"+fact.ID.String(), map[string]any{"text": "Новый текст", "version": 42}, http.StatusConflict)
	do(http.MethodPut, "/projects/"+project.ID.String()+"/memory/"+fact.ID.String()+"/pin", nil, http.StatusOK)
	raw = do(http.MethodGet, "/internal/v1/projects/"+project.ID.String()+"/agent-context?userId="+uid, nil, http.StatusOK)
	if !strings.Contains(string(raw), "Отвечай кратко") || !strings.Contains(string(raw), "Отчёт по релизу") {
		t.Fatalf("agent-context: %s", raw)
	}
	do(http.MethodPut, "/projects/"+project.ID.String()+"/mount", map[string]any{"clientId": "tab-1", "mode": "read_only"}, http.StatusCreated)
	do(http.MethodPut, "/projects/"+project.ID.String()+"/mount", map[string]any{"clientId": "tab-1", "mode": "full_access", "confirmFullAccess": true}, http.StatusConflict)
	do(http.MethodPatch, "/projects/"+project.ID.String()+"/mount/mode", map[string]any{"mode": "read_only"}, http.StatusOK)
	do(http.MethodDelete, "/projects/"+project.ID.String()+"/mount", nil, http.StatusNoContent)
	do(http.MethodPost, "/projects/"+project.ID.String()+"/topics", map[string]any{"title": "Новая тема"}, http.StatusCreated)
	raw = do(http.MethodGet, "/projects/"+project.ID.String()+"/topics", nil, http.StatusOK)
	if !strings.Contains(string(raw), "Новая тема") && !strings.Contains(string(raw), `"title"`) {
		t.Fatalf("topics: %s", raw)
	}
	raw = do(http.MethodPut, "/settings", map[string]any{"maxProjects": 5, "maxActiveTopicsPerProject": 3, "mountingEnabled": true, "fullAccessEnabled": false}, http.StatusOK)
	if !strings.Contains(string(raw), `"maxProjects":5`) {
		t.Fatalf("settings: %s", raw)
	}
	raw = do(http.MethodGet, "/stats?days=30", nil, http.StatusOK)
	if !strings.Contains(string(raw), "user@example.test") {
		t.Fatalf("stats users: %s", raw)
	}
	do(http.MethodPost, "/internal/v1/jobs/projects.stats_snapshot", map[string]any{}, http.StatusOK)
	raw = do(http.MethodGet, "/stats?days=30", nil, http.StatusOK)
	if !strings.Contains(string(raw), `"points":[{"day":`) {
		t.Fatalf("stats snapshot point is missing: %s", raw)
	}
	do(http.MethodDelete, "/projects/"+project.ID.String(), nil, http.StatusNoContent)
	core.mu.Lock()
	defer core.mu.Unlock()
	seen := map[string]bool{}
	for _, ev := range core.audits {
		seen[ev.Action] = true
	}
	for _, action := range []string{"project.created", "project.renamed", "project.deleted", "project.mount.started", "project.mount.stopped", "project.mount.mode_changed", "project.topic.created", "projects.settings.changed"} {
		if !seen[action] {
			t.Errorf("audit event %s is missing; got %#v", action, core.audits)
		}
	}
	if len(core.purged) == 0 {
		t.Error("core purge was not called")
	}
}

func mustPool(t *testing.T, dsn string) *pgxpool.Pool {
	t.Helper()
	p, err := pgxpool.New(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

func TestMCPDeclaration(t *testing.T) {
	s := NewServer(Config{Version: "1.2.0"}, nil)
	manifest := s.cfg.Manifest()
	if manifest["mcp"] == nil {
		t.Fatal("mcp endpoint is not declared")
	}
}
