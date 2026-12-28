package plugin

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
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

func TestFactValidation(t *testing.T) {
	text, ok := normalizeFactText("  Клиент согласовал срок  ")
	if !ok || text != "Клиент согласовал срок" {
		t.Fatalf("normalizeFactText = %q, %v", text, ok)
	}
	if _, ok := normalizeFactText(" "); ok {
		t.Fatal("blank fact accepted")
	}
}
