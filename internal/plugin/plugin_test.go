package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestManifest(t *testing.T) {
	m := Config{Version: "1.2.0"}.Manifest()
	if m["id"] != "projects" || m["version"] != "1.2.0" || m["apiVersion"] != "1" {
		t.Fatalf("unexpected manifest: %#v", m)
	}
	ui, ok := m["ui"].(map[string]any)
	if !ok {
		t.Fatal("ui is missing")
	}
	if ui["entry"] != "/plugins/projects/ui/remoteEntry.js" {
		t.Fatalf("entry = %v", ui["entry"])
	}
	if _, ok := ui["chatNav"]; !ok {
		t.Fatal("chatNav slot is missing")
	}
	if _, ok := ui["chatContext"]; !ok {
		t.Fatal("chatContext slot is missing")
	}
	if kinds, ok := m["jobKinds"].([]map[string]any); !ok || len(kinds) != 1 || kinds[0]["kind"] != "projects.stats_snapshot" {
		t.Fatalf("jobKinds = %#v", m["jobKinds"])
	}
}

func TestHealthAndManifestHTTP(t *testing.T) {
	s := NewServer(Config{Version: "1.2.0"}, nil)
	h := s.Handler()
	for _, path := range []string{"/healthz", "/plugin/manifest"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d", path, rec.Code)
		}
		if path == "/plugin/manifest" {
			var got map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got["id"] != "projects" {
				t.Fatalf("manifest id = %v", got["id"])
			}
		}
	}
}

func TestNormalizeProjectName(t *testing.T) {
	if _, _, ok := normalizeName("   "); ok {
		t.Fatal("blank name accepted")
	}
	name, key, ok := normalizeName("  Квартальный   отчёт  ")
	if !ok || name != "Квартальный   отчёт" || key != "квартальный отчёт" {
		t.Fatalf("normalizeName = %q, %q, %v", name, key, ok)
	}
	if _, _, ok := normalizeName(string(make([]rune, 81))); ok {
		t.Fatal("long name accepted")
	}
}

func TestBuildTSQuery(t *testing.T) {
	got := buildTSQuery("Отчёт релиз")
	if got != "отчет & релиз:*" {
		t.Fatalf("buildTSQuery = %q", got)
	}
	if got := buildTSQuery("договорённости"); got != "договоренности:*" {
		t.Fatalf("ё normalization = %q", got)
	}
	if got := buildTSQuery("   "); got != "" {
		t.Fatalf("empty query = %q", got)
	}
}

// FTR.NAB.PRJ-0001 R15 (qa PRJ-79): project tools resolve the current topic
// project from the signed token and reject a different explicit projectId.
func TestResolveMCPProject(t *testing.T) {
	pid := uuid.New()
	other := uuid.New()
	if got, err := resolveMCPProject("", pid.String()); err != nil || got != pid {
		t.Fatalf("claim project without argument = %v, %v", got, err)
	}
	if got, err := resolveMCPProject(pid.String(), pid.String()); err != nil || got != pid {
		t.Fatalf("matching explicit project = %v, %v", got, err)
	}
	if _, err := resolveMCPProject(other.String(), pid.String()); err == nil {
		t.Fatal("explicit project different from the current topic project accepted")
	}
	if got, err := resolveMCPProject(pid.String(), ""); err != nil || got != pid {
		t.Fatalf("explicit project outside a topic = %v, %v", got, err)
	}
	if _, err := resolveMCPProject("", ""); err == nil {
		t.Fatal("missing projectId outside a topic accepted")
	}
	if _, err := resolveMCPProject("not-a-uuid", ""); err == nil {
		t.Fatal("invalid projectId accepted")
	}
}

// FTR.NAB.PRJ-0001 R18 (qa PRJ-85): every MCP tool declares an object
// inputSchema; a null schema broke the whole Nabu MCP tool list in the chat.
func TestMCPToolsDeclareInputSchema(t *testing.T) {
	s := NewServer(Config{Version: "1.2.0"}, nil)
	body := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`)
	req := httptest.NewRequest(http.MethodPost, "/mcp", bytes.NewReader(body))
	rec := httptest.NewRecorder()
	s.MCPHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var out struct {
		Result struct {
			Tools []struct {
				Name        string         `json:"name"`
				InputSchema map[string]any `json:"inputSchema"`
				Annotations struct {
					ReadOnlyHint bool `json:"readOnlyHint"`
				} `json:"annotations"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Result.Tools) != 4 {
		t.Fatalf("tools = %d", len(out.Result.Tools))
	}
	readOnly := map[string]bool{"project_info": true, "project_memory_search": true}
	required := map[string][]string{
		"project_memory_add":    {"text"},
		"project_memory_update": {"factId", "text", "version"},
	}
	for _, tool := range out.Result.Tools {
		if tool.InputSchema == nil || tool.InputSchema["type"] != "object" {
			t.Fatalf("%s schema = %#v", tool.Name, tool.InputSchema)
		}
		if _, ok := tool.InputSchema["properties"].(map[string]any); !ok {
			t.Fatalf("%s schema has no properties: %#v", tool.Name, tool.InputSchema)
		}
		if tool.Annotations.ReadOnlyHint != readOnly[tool.Name] {
			t.Fatalf("%s readOnlyHint = %v", tool.Name, tool.Annotations.ReadOnlyHint)
		}
		wantRequired := required[tool.Name]
		if wantRequired == nil {
			continue
		}
		raw, _ := json.Marshal(tool.InputSchema["required"])
		var got []string
		_ = json.Unmarshal(raw, &got)
		if len(got) != len(wantRequired) {
			t.Fatalf("%s required = %v", tool.Name, got)
		}
		for i := range wantRequired {
			if got[i] != wantRequired[i] {
				t.Fatalf("%s required = %v", tool.Name, got)
			}
		}
	}
}

// FTR.NAB.PRJ-0001 R17: a fact's source is available while its topic exists
// (active or archived) and is marked deleted only after the core removes it.
func TestMarkSourceAvailability(t *testing.T) {
	uid, pid := uuid.New(), uuid.New()
	active, archived, deleted := uuid.New(), uuid.New(), uuid.New()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/internal/v1/projects/"+pid.String()+"/topics" || r.URL.Query().Get("userId") != uid.String() {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode([]coreTopic{
			{ID: active, Title: "Активная"},
			{ID: archived, Title: "Архивная", Archived: true},
		})
	}))
	defer srv.Close()
	s := NewServer(Config{CoreURL: srv.URL, Secret: "secret"}, nil)
	facts := []Fact{
		{SourceConversationID: &active},
		{SourceConversationID: &archived},
		{SourceConversationID: &deleted},
		{},
	}
	s.markSourceAvailability(context.Background(), uid, pid, facts)
	if !facts[0].SourceAvailable || !facts[1].SourceAvailable {
		t.Fatalf("existing sources marked deleted: %+v", facts)
	}
	if facts[2].SourceAvailable {
		t.Fatal("deleted source marked available")
	}
	if facts[3].SourceAvailable {
		t.Fatal("fact without source marked available")
	}

	// Core is unreachable: the source is not falsely shown as deleted.
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer down.Close()
	broken := NewServer(Config{CoreURL: down.URL, Secret: "secret"}, nil)
	unknown := []Fact{{SourceConversationID: &active}}
	broken.markSourceAvailability(context.Background(), uid, pid, unknown)
	if !unknown[0].SourceAvailable {
		t.Fatal("source marked deleted while core is unavailable")
	}
}

func TestFactValidation(t *testing.T) {
	text, ok := normalizeFactText("  Клиент согласовал срок  ")
	if !ok || text != "Клиент согласовал срок" {
		t.Fatalf("normalizeFactText = %q, %v", text, ok)
	}
	if _, ok := normalizeFactText(" "); ok {
		t.Fatal("blank fact accepted")
	}
}

// FTR.NAB.PRJ-0001 tech §6: the plugin keeps its daily statistics job in the core.
func TestReconcileStatsJob(t *testing.T) {
	type call struct {
		method, path string
		body         map[string]any
	}
	run := func(jobs []corePluginJob, wantPost, wantPatch, wantDelete int) []call {
		t.Helper()
		var calls []call
		active := append([]corePluginJob(nil), jobs...)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			calls = append(calls, call{r.Method, r.URL.Path, body})
			base := "/internal/v1/plugins/projects/jobs"
			switch {
			case r.Method == http.MethodGet && r.URL.Path == base:
				_ = json.NewEncoder(w).Encode(map[string]any{"items": active})
			case r.Method == http.MethodPost && r.URL.Path == base:
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(map[string]any{"id": uuid.New()})
			case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, base+"/"):
				_, _ = w.Write([]byte(`{"ok":true}`))
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, base+"/"):
				w.WriteHeader(http.StatusNoContent)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()
		s := NewServer(Config{CoreURL: srv.URL, Secret: "secret"}, nil)
		s.reconcileStatsJob(context.Background())
		var post, patch, del int
		for _, c := range calls[1:] {
			switch c.method {
			case http.MethodPost:
				post++
				if c.body["kind"] != "projects.stats_snapshot" || c.body["schedule"] != statsSnapshotSchedule {
					t.Fatalf("create body = %#v", c.body)
				}
			case http.MethodPatch:
				patch++
			case http.MethodDelete:
				del++
			}
		}
		if post != wantPost || patch != wantPatch || del != wantDelete {
			t.Fatalf("posts=%d patches=%d deletes=%d, want %d/%d/%d; calls %#v", post, patch, del, wantPost, wantPatch, wantDelete, calls)
		}
		return calls
	}
	sched := statsSnapshotSchedule
	run(nil, 1, 0, 0)
	run([]corePluginJob{{ID: uuid.New(), Kind: "projects.stats_snapshot", Schedule: &sched, State: "active"}}, 0, 0, 0)
	calls := run([]corePluginJob{{ID: uuid.New(), Kind: "projects.stats_snapshot", Schedule: &sched, State: "error"}}, 0, 1, 0)
	if calls[1].body["state"] != "active" {
		t.Fatalf("activate body = %#v", calls[1].body)
	}
	run([]corePluginJob{
		{ID: uuid.New(), Kind: "projects.stats_snapshot", Schedule: &sched, State: "active"},
		{ID: uuid.New(), Kind: "projects.stats_snapshot", Schedule: &sched, State: "active"},
	}, 0, 0, 1)
}
