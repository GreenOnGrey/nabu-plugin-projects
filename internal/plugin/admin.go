package plugin

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

type Settings struct {
	MaxProjects               int  `json:"maxProjects"`
	MaxActiveTopicsPerProject int  `json:"maxActiveTopicsPerProject"`
	MountingEnabled           bool `json:"mountingEnabled"`
	FullAccessEnabled         bool `json:"fullAccessEnabled"`
}

func (s *Server) registerSettingsRoutes(r chi.Router) {
	r.Get("/settings", s.requireAdmin(s.getSettings))
	r.Put("/settings", s.requireAdmin(s.putSettings))
	r.Get("/stats", s.requireAdmin(s.getStats))
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !hasScope(claimsFrom(r.Context()), "admin") {
			errJSON(w, http.StatusForbidden, "forbidden", "administrator role is required")
			return
		}
		next(w, r)
	}
}

func (s *Server) getSettingsData(ctx context.Context) (*Settings, error) {
	var st Settings
	err := s.pool.QueryRow(ctx, `SELECT max_projects, max_active_topics, mounting_enabled, full_access_enabled
		FROM project_settings WHERE id = 1`).Scan(&st.MaxProjects, &st.MaxActiveTopicsPerProject, &st.MountingEnabled, &st.FullAccessEnabled)
	if err != nil {
		return nil, err
	}
	return &st, nil
}

func (s *Server) getSettings(w http.ResponseWriter, r *http.Request) {
	st, err := s.getSettingsData(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	writeJSON(w, st)
}

func (s *Server) putSettings(w http.ResponseWriter, r *http.Request) {
	var st Settings
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&st); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	if st.MaxProjects < 1 || st.MaxProjects > 200 || st.MaxActiveTopicsPerProject < 1 || st.MaxActiveTopicsPerProject > 100 {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_settings", "settings are out of range")
		return
	}
	_, err := s.pool.Exec(r.Context(), `UPDATE project_settings SET max_projects = $1, max_active_topics = $2,
		mounting_enabled = $3, full_access_enabled = $4, updated_at = now() WHERE id = 1`,
		st.MaxProjects, st.MaxActiveTopicsPerProject, st.MountingEnabled, st.FullAccessEnabled)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to save settings")
		return
	}
	var adminID *uuid.UUID
	if c := claimsFrom(r.Context()); c != nil {
		if id, err := uuid.Parse(c.Uid); err == nil {
			adminID = &id
		}
	}
	s.audit(r.Context(), adminID, "projects.settings.changed", nil, "", "ok", "")
	if !st.MountingEnabled || !st.FullAccessEnabled {
		rows, _ := s.pool.Query(r.Context(), `SELECT project_id, user_id, mode FROM project_mounts
			WHERE status = 'active' AND (NOT $1 OR (NOT $2 AND mode = 'full_access'))`, st.MountingEnabled, st.FullAccessEnabled)
		type paused struct {
			pid, uid uuid.UUID
			mode     string
		}
		var list []paused
		if rows != nil {
			for rows.Next() {
				var p paused
				if rows.Scan(&p.pid, &p.uid, &p.mode) == nil {
					list = append(list, p)
				}
			}
			rows.Close()
		}
		for _, p := range list {
			_, _ = s.pool.Exec(r.Context(), `UPDATE project_mounts SET status = 'paused_by_admin', error_code = 'admin_disabled', updated_at = now() WHERE project_id = $1`, p.pid)
			uid, pid, mode := p.uid, p.pid, p.mode
			s.coreSetWorkspaceState(r.Context(), uid, pid, mode, "paused_by_admin", true)
			s.audit(r.Context(), &uid, "project.mount.paused", &pid, mode, "ok", "admin_disabled")
		}
	}
	writeJSON(w, st)
}

type StatsPoint struct {
	Day           string `json:"day"`
	ProjectsCount int    `json:"projectsCount"`
	BytesUsed     int64  `json:"bytesUsed"`
}

type StatsUser struct {
	UserID         uuid.UUID `json:"userId"`
	Email          string    `json:"email"`
	Projects       int       `json:"projects"`
	ActiveTopics   int       `json:"activeTopics"`
	BytesUsed      int64     `json:"bytesUsed"`
	LastActivityAt time.Time `json:"lastActivityAt"`
}

type Stats struct {
	Days    int          `json:"days"`
	Points  []StatsPoint `json:"points"`
	Current StatsPoint   `json:"current"`
	Users   []StatsUser  `json:"users"`
}

func (s *Server) getStats(w http.ResponseWriter, r *http.Request) {
	days := 30
	switch r.URL.Query().Get("days") {
	case "90":
		days = 90
	case "365":
		days = 365
	}
	rows, err := s.pool.Query(r.Context(), `SELECT day::text, projects_count, bytes_used FROM project_stats_daily
		WHERE day >= current_date - $1::int ORDER BY day`, days)
	if err != nil {
		errJSON(w, http.StatusServiceUnavailable, "stats_unavailable", "statistics are unavailable")
		return
	}
	defer rows.Close()
	points := make([]StatsPoint, 0)
	for rows.Next() {
		var p StatsPoint
		if err := rows.Scan(&p.Day, &p.ProjectsCount, &p.BytesUsed); err != nil {
			errJSON(w, http.StatusServiceUnavailable, "stats_unavailable", "statistics are unavailable")
			return
		}
		points = append(points, p)
	}
	var current StatsPoint
	current.Day = time.Now().UTC().Format("2006-01-02")
	_ = s.pool.QueryRow(r.Context(), `SELECT count(*) FROM projects`).Scan(&current.ProjectsCount)
	if bytes, err := s.coreStorageUsage(r.Context()); err == nil {
		current.BytesUsed = bytes
	}
	users := s.userStats(r.Context())
	writeJSON(w, Stats{Days: days, Points: points, Current: current, Users: users})
}

func (s *Server) userStats(ctx context.Context) []StatsUser {
	rows, err := s.pool.Query(ctx, `SELECT user_id, id, last_activity_at FROM projects`)
	if err != nil {
		return []StatsUser{}
	}
	defer rows.Close()
	byUser := map[uuid.UUID]*StatsUser{}
	projectIDs := map[uuid.UUID][]uuid.UUID{}
	order := make([]uuid.UUID, 0)
	for rows.Next() {
		var uid, pid uuid.UUID
		var last time.Time
		if rows.Scan(&uid, &pid, &last) != nil {
			continue
		}
		u := byUser[uid]
		if u == nil {
			u = &StatsUser{UserID: uid, LastActivityAt: last}
			byUser[uid] = u
			order = append(order, uid)
		}
		u.Projects++
		if last.After(u.LastActivityAt) {
			u.LastActivityAt = last
		}
		projectIDs[uid] = append(projectIDs[uid], pid)
	}
	ids := make([]uuid.UUID, 0, len(order))
	for _, uid := range order {
		ids = append(ids, uid)
	}
	emails := s.coreEmails(ctx, ids)
	bytesByUser := s.coreStorageUsageByUser(ctx)
	out := make([]StatsUser, 0, len(order))
	for _, uid := range order {
		u := byUser[uid]
		u.Email = emails[uid.String()]
		if u.Email == "" {
			u.Email = uid.String()
		}
		u.BytesUsed = bytesByUser[uid.String()]
		for _, pid := range projectIDs[uid] {
			if topics, err := s.coreTopics(ctx, uid, pid); err == nil {
				for _, t := range topics {
					if !t.Archived {
						u.ActiveTopics++
					}
				}
			}
		}
		out = append(out, *u)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Projects != out[j].Projects {
			return out[i].Projects > out[j].Projects
		}
		if out[i].BytesUsed != out[j].BytesUsed {
			return out[i].BytesUsed > out[j].BytesUsed
		}
		return out[i].Email < out[j].Email
	})
	return out
}

func (s *Server) JobHTTP(w http.ResponseWriter, r *http.Request) {
	if chi.URLParam(r, "kind") == "projects.stats_snapshot" {
		var count int
		var bytes int64
		if err := s.pool.QueryRow(r.Context(), `SELECT count(*) FROM projects`).Scan(&count); err == nil {
			if b, err := s.coreStorageUsage(r.Context()); err == nil {
				bytes = b
			}
			_, _ = s.pool.Exec(r.Context(), `INSERT INTO project_stats_daily (day, projects_count, bytes_used)
				VALUES (current_date - 1, $1, $2) ON CONFLICT (day) DO UPDATE SET projects_count = EXCLUDED.projects_count, bytes_used = EXCLUDED.bytes_used`, count, bytes)
			_, _ = s.pool.Exec(r.Context(), `DELETE FROM project_stats_daily WHERE day < current_date - 365`)
		}
	}
	s.jobsOK.Add(1)
	writeJSON(w, map[string]any{"status": "ok"})
}

func (s *Server) EventsHTTP(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Type   string `json:"type"`
		UserID string `json:"userId"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	if in.Type == "user.purged" {
		if uid, err := uuid.Parse(in.UserID); err == nil {
			_, _ = s.pool.Exec(r.Context(), `DELETE FROM projects WHERE user_id = $1`, uid)
		}
	}
	writeJSON(w, map[string]any{"status": "ok"})
}

func (s *Server) MCPHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"params"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "parse error"}})
		return
	}
	respID := req.ID
	switch req.Method {
	case "initialize":
		writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": respID, "result": map[string]any{
			"protocolVersion": "2025-06-18", "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{"name": "projects", "version": s.cfg.Version},
		}})
	case "tools/list":
		writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": respID, "result": map[string]any{"tools": []map[string]any{
			{"name": "project_info", "description": "Show the current project of the topic (projectId is optional and defaults to the topic project), its mount mode and existing files with read-only flags. Call it before creating or editing any project file and reuse the exact existing path and name."},
			{"name": "project_memory_search", "description": "Full-text search of project facts; projectId defaults to the current topic project"},
			{"name": "project_memory_add", "description": "Add a project fact; projectId defaults to the current topic project"},
			{"name": "project_memory_update", "description": "Update a project fact with version check; projectId defaults to the current topic project"},
		}}})
	case "tools/call":
		text, code, err := s.mcpToolCall(r.Context(), claimsFrom(r.Context()), req.Params.Name, req.Params.Arguments)
		if err != nil {
			writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": respID, "error": map[string]any{"code": code, "message": err.Error()}})
			return
		}
		writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": respID, "result": map[string]any{
			"content": []map[string]any{{"type": "text", "text": text}},
		}})
	default:
		writeJSON(w, map[string]any{"jsonrpc": "2.0", "id": respID, "error": map[string]any{"code": -32601, "message": "method not found"}})
	}
}
