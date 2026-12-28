package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/GreenOnGrey/nabu-plugin-projects/migrations"
)

const pluginID = "projects"

// Manifest is served at GET /plugin/manifest (FTR.NAB.PLG-0001 tech §3).
func (c Config) Manifest() map[string]any {
	v := c.Version
	if v == "" {
		v = "dev"
	}
	return map[string]any{
		"id": pluginID, "name": "Projects", "version": v,
		"apiVersion": "1",
		"ui": map[string]any{
			"entry": "/plugins/projects/ui/remoteEntry.js", "uiKit": "1.52.0",
			"chatNav":       []map[string]any{{"key": "projects", "export": "./chat-nav", "labelKey": "nav.projects", "before": "topics"}},
			"chatContext":   []map[string]any{{"key": "project-context", "export": "./chat-context"}},
			"chatPage":      true,
			"projectTopics": true,
			"adminSections": []map[string]any{{"key": "projects-admin", "labelKey": "admin.projects.title", "icon": "folder"}},
			"spaceSections": []map[string]any{{"key": "projects", "root": ".projects", "labelKey": "space.blocks.projects", "icon": "box", "order": 30, "readOnly": true, "entryLabels": "/internal/v1/projects/names"}},
		},
		"mcp":       map[string]any{"url": "/mcp"},
		"jobKinds":  []map[string]any{{"kind": "projects.stats_snapshot", "timeoutSec": 300, "maxAttempts": 3}},
		"lifecycle": map[string]any{"userData": true},
		"agentPrompt": "В темах проектов работай в каталоге проекта .projects/<id>/: относительные пути и bash относятся к нему, абсолютные пути /work/... по-прежнему ведут в остальное пространство. " +
			"Перед созданием или изменением файла сначала вызови project_info без projectId (он вернёт текущий проект темы, права и список файлов) и посмотри существующие файлы проекта: " +
			"используй точный путь и имя существующего файла, не создавай дубликат с похожим именем. project_memory_search используй перед работой с памятью проекта. " +
			"Сохраняй устойчивые решения и договорённости через project_memory_add или project_memory_update, не дублируя существующие факты.",
	}
}

// Migrate applies the plugin migrations to its own database.
func Migrate(ctx context.Context, dsn string) error {
	if dsn == "" {
		return fmt.Errorf("DATABASE_URL is required")
	}
	db, err := goose.OpenDBWithDriver("pgx", dsn)
	if err != nil {
		return err
	}
	defer db.Close()
	goose.SetBaseFS(migrations.FS)
	if err := goose.SetDialect("postgres"); err != nil {
		return err
	}
	return goose.UpContext(ctx, db, ".")
}

// Server owns the plugin HTTP routes and the database pool.
type Server struct {
	cfg      Config
	pool     *pgxpool.Pool
	jobsOK   atomic.Int64
	jobsErr  atomic.Int64
	requests atomic.Int64
}

// NewServer builds the plugin server for the given configuration and database.
func NewServer(cfg Config, pool *pgxpool.Pool) *Server {
	return &Server{cfg: cfg, pool: pool}
}

// Handler mounts the plugin HTTP API: manifest, MCP, jobs, lifecycle events,
// public and admin project routes, and UI.
func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(s.countRequests)
	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"status": "ok"})
	})
	r.Get("/plugin/manifest", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		writeJSON(w, s.cfg.Manifest())
	})
	r.Get("/metrics", s.MetricsHTTP)
	r.Group(func(r chi.Router) {
		r.Use(authenticate(s.cfg))
		r.Post("/mcp", s.MCPHTTP)
		r.Post("/internal/v1/jobs/{kind}", s.JobHTTP)
		r.Post("/internal/v1/events", s.EventsHTTP)
		r.Get("/internal/v1/projects/{id}/agent-context", s.agentContext)
		r.Get("/internal/v1/projects/{id}/binding", s.binding)
		r.Put("/internal/v1/projects/{id}/workspace-state", s.setWorkspaceState)
		r.Post("/internal/v1/projects/{id}/sync/lease", s.syncLease)
		r.Post("/internal/v1/projects/names", s.projectNames)
		s.registerProjectRoutes(r)
		s.registerMemoryRoutes(r)
		s.registerSettingsRoutes(r)
	})
	if st, err := os.Stat(s.cfg.WebDir); err == nil && st.IsDir() {
		root := http.FileServer(http.Dir(s.cfg.WebDir))
		files := http.StripPrefix("/plugins/projects/ui/", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			path := strings.TrimLeft(req.URL.Path, "/")
			if path == "" || path == "remoteEntry.js" || path == "index.html" {
				w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
				w.Header().Set("Pragma", "no-cache")
				w.Header().Set("Expires", "0")
			} else if strings.HasPrefix(path, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			root.ServeHTTP(w, req)
		}))
		r.Handle("/plugins/projects/ui/*", files)
	}
	return r
}

func (s *Server) countRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.requests.Add(1)
		next.ServeHTTP(w, r)
	})
}

// MetricsHTTP serves Prometheus metrics of the projects plugin.
func (s *Server) MetricsHTTP(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	fmt.Fprintf(w, "# HELP nabu_plugin_projects_requests_total HTTP requests to the projects plugin.\n")
	fmt.Fprintf(w, "# TYPE nabu_plugin_projects_requests_total counter\n")
	fmt.Fprintf(w, "nabu_plugin_projects_requests_total %d\n", s.requests.Load())
	fmt.Fprintf(w, "# HELP nabu_plugin_projects_jobs_total Jobs of the projects plugin by result.\n")
	fmt.Fprintf(w, "# TYPE nabu_plugin_projects_jobs_total counter\n")
	fmt.Fprintf(w, "nabu_plugin_projects_jobs_total{result=\"ok\"} %d\n", s.jobsOK.Load())
	fmt.Fprintf(w, "nabu_plugin_projects_jobs_total{result=\"error\"} %d\n", s.jobsErr.Load())
}

// Run serves the plugin HTTP API.
func Run(ctx context.Context, cfg Config) error {
	if cfg.DatabaseURL == "" {
		return fmt.Errorf("DATABASE_URL is required")
	}
	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		return fmt.Errorf("postgres: %w", err)
	}
	server := NewServer(cfg, pool)
	go server.statsJobLoop(ctx)
	srv := &http.Server{Addr: cfg.Addr, Handler: server.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	slog.Info("projects plugin listening", "addr", cfg.Addr)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, v any) {
	writeJSONStatus(w, http.StatusOK, v)
}

func writeJSONStatus(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func errJSON(w http.ResponseWriter, status int, code, message string) {
	writeJSONStatus(w, status, map[string]any{"error": map[string]any{"code": code, "message": message}})
}

func hasScope(c *CoreClaims, scope string) bool {
	if c == nil {
		return false
	}
	for _, s := range c.Scope {
		if s == scope {
			return true
		}
	}
	return false
}
