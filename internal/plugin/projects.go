package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type Project struct {
	ID               uuid.UUID `json:"id"`
	Name             string    `json:"name"`
	Instructions     *string   `json:"instructions"`
	CreatedAt        time.Time `json:"createdAt"`
	UpdatedAt        time.Time `json:"updatedAt"`
	LastActivityAt   time.Time `json:"lastActivityAt"`
	TopicCount       int       `json:"topicCount"`
	ActiveTopicCount int       `json:"activeTopicCount"`
	FactCount        int       `json:"factCount"`
	Mount            Mount     `json:"mount"`
	InstructionsSet  bool      `json:"instructionsSet"`
}

type Mount struct {
	ProjectID      uuid.UUID  `json:"projectId"`
	Status         string     `json:"status"`
	Mode           string     `json:"mode"`
	ActiveClientID *string    `json:"activeClientId"`
	LeaseExpiresAt *time.Time `json:"leaseExpiresAt"`
	LastSyncAt     *time.Time `json:"lastSyncAt"`
	ErrorCode      *string    `json:"errorCode"`
	ConflictCount  int        `json:"conflictCount"`
}

func (p *Project) finish() {
	p.InstructionsSet = p.Instructions != nil && strings.TrimSpace(*p.Instructions) != ""
}

func normalizeName(name string) (string, string, bool) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 80 {
		return "", "", false
	}
	key := strings.ToLower(strings.Join(strings.Fields(trimmed), " "))
	return trimmed, key, true
}

func currentUser(ctx context.Context) (uuid.UUID, error) {
	c := claimsFrom(ctx)
	if c == nil {
		return uuid.Nil, errors.New("unauthorized")
	}
	uid, err := uuid.Parse(c.Uid)
	if err != nil {
		return uuid.Nil, errors.New("unauthorized")
	}
	return uid, nil
}

func (s *Server) registerProjectRoutes(r chi.Router) {
	r.Get("/limits", s.getLimits)
	r.Get("/projects", s.listProjects)
	r.Post("/projects", s.createProject)
	r.Get("/projects/{id}", s.getProject)
	r.Patch("/projects/{id}", s.patchProject)
	r.Delete("/projects/{id}", s.deleteProject)
	r.Get("/projects/{id}/mount", s.getMount)
	r.Put("/projects/{id}/mount", s.startMount)
	r.Delete("/projects/{id}/mount", s.stopMount)
	r.Patch("/projects/{id}/mount/mode", s.changeMountMode)
	r.Get("/projects/{id}/topics", s.listTopics)
	r.Post("/projects/{id}/topics", s.createTopic)
	r.Delete("/projects/{id}/topics/{topicId}", s.deleteTopic)
}

func (s *Server) getLimits(w http.ResponseWriter, r *http.Request) {
	if _, err := currentUser(r.Context()); err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	st, err := s.getSettingsData(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	writeJSON(w, map[string]any{
		"maxProjects":               st.MaxProjects,
		"maxActiveTopicsPerProject": st.MaxActiveTopicsPerProject,
		"mountingEnabled":           st.MountingEnabled,
		"fullAccessEnabled":         st.FullAccessEnabled,
	})
}

func (s *Server) projectByID(ctx context.Context, uid, id uuid.UUID) (*Project, error) {
	var p Project
	err := s.pool.QueryRow(ctx, `
		SELECT p.id, p.name, p.instructions, p.created_at, p.updated_at, p.last_activity_at,
		       (SELECT count(*) FROM project_facts f WHERE f.project_id = p.id)
		FROM projects p WHERE p.id = $1 AND p.user_id = $2`, id, uid).
		Scan(&p.ID, &p.Name, &p.Instructions, &p.CreatedAt, &p.UpdatedAt, &p.LastActivityAt, &p.FactCount)
	if err != nil {
		return nil, err
	}
	p.Mount = Mount{ProjectID: p.ID, Status: "none", Mode: "read_only"}
	var mode, status string
	var client *string
	var lease, last *time.Time
	var code *string
	err = s.pool.QueryRow(ctx, `SELECT mode, status, active_client_id, lease_expires_at, last_sync_at, error_code
		FROM project_mounts WHERE project_id = $1`, id).Scan(&mode, &status, &client, &lease, &last, &code)
	if err == nil {
		p.Mount.Mode, p.Mount.Status, p.Mount.ActiveClientID, p.Mount.LeaseExpiresAt, p.Mount.LastSyncAt, p.Mount.ErrorCode = mode, status, client, lease, last, code
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	p.finish()
	return &p, nil
}

func (s *Server) listProjects(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	rows, err := s.pool.Query(r.Context(), `
		SELECT p.id, p.name, p.instructions, p.created_at, p.updated_at, p.last_activity_at,
		       (SELECT count(*) FROM project_facts f WHERE f.project_id = p.id)
		FROM projects p WHERE p.user_id = $1 ORDER BY p.last_activity_at DESC, p.created_at DESC`, uid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to list projects")
		return
	}
	defer rows.Close()
	out := make([]Project, 0)
	for rows.Next() {
		var p Project
		if err := rows.Scan(&p.ID, &p.Name, &p.Instructions, &p.CreatedAt, &p.UpdatedAt, &p.LastActivityAt, &p.FactCount); err != nil {
			errJSON(w, http.StatusInternalServerError, "internal_error", "failed to list projects")
			return
		}
		p.Mount = Mount{ProjectID: p.ID, Status: "none", Mode: "read_only"}
		p.finish()
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to list projects")
		return
	}
	writeJSON(w, out)
}

type projectCreate struct {
	Name string `json:"name"`
}

func (s *Server) createProject(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var in projectCreate
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	name, key, ok := normalizeName(in.Name)
	if !ok {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_project_name", "project name must be 1..80 characters")
		return
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	defer tx.Rollback(r.Context())
	var limit int
	if err := tx.QueryRow(r.Context(), `SELECT max_projects FROM project_settings WHERE id = 1 FOR UPDATE`).Scan(&limit); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	var count int
	if err := tx.QueryRow(r.Context(), `SELECT count(*) FROM projects WHERE user_id = $1`, uid).Scan(&count); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	if count >= limit {
		errJSON(w, http.StatusConflict, "project_limit_exceeded", "project limit reached")
		return
	}
	var id uuid.UUID
	err = tx.QueryRow(r.Context(), `INSERT INTO projects (user_id, name, name_key) VALUES ($1, $2, $3) RETURNING id`, uid, name, key).Scan(&id)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			errJSON(w, http.StatusConflict, "project_name_taken", "project with this name already exists")
			return
		}
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to create project")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to create project")
		return
	}
	s.audit(r.Context(), &uid, "project.created", &id, "", "ok", "")
	p, err := s.projectByID(r.Context(), uid, id)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read project")
		return
	}
	writeJSONStatus(w, http.StatusCreated, p)
}

func (s *Server) getProject(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	p, err := s.projectByID(r.Context(), uid, id)
	if errors.Is(err, pgx.ErrNoRows) {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read project")
		return
	}
	writeJSON(w, p)
}

type projectPatch struct {
	Name         *string `json:"name"`
	Instructions *string `json:"instructions"`
}

func (s *Server) patchProject(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in projectPatch
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	if in.Instructions != nil && utf8.RuneCountInString(*in.Instructions) > 8000 {
		errJSON(w, http.StatusUnprocessableEntity, "instructions_too_long", "instructions are limited to 8000 characters")
		return
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	defer tx.Rollback(r.Context())
	var exists bool
	if err := tx.QueryRow(r.Context(), `SELECT true FROM projects WHERE id = $1 AND user_id = $2 FOR UPDATE`, id, uid).Scan(&exists); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if in.Name != nil {
		name, key, ok := normalizeName(*in.Name)
		if !ok {
			errJSON(w, http.StatusUnprocessableEntity, "invalid_project_name", "project name must be 1..80 characters")
			return
		}
		if _, err := tx.Exec(r.Context(), `UPDATE projects SET name = $1, name_key = $2, updated_at = now() WHERE id = $3`, name, key, id); err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				errJSON(w, http.StatusConflict, "project_name_taken", "project with this name already exists")
				return
			}
			errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update project")
			return
		}
	}
	if in.Instructions != nil {
		if _, err := tx.Exec(r.Context(), `UPDATE projects SET instructions = $1, updated_at = now() WHERE id = $2`, *in.Instructions, id); err != nil {
			errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update project")
			return
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update project")
		return
	}
	if in.Name != nil {
		s.audit(r.Context(), &uid, "project.renamed", &id, "", "ok", "")
	}
	p, err := s.projectByID(r.Context(), uid, id)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read project")
		return
	}
	writeJSON(w, p)
}

func (s *Server) deleteProject(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	tag, err := s.pool.Exec(r.Context(), `DELETE FROM projects WHERE id = $1 AND user_id = $2`, id, uid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to delete project")
		return
	}
	if tag.RowsAffected() == 0 {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	s.corePurgeProject(r.Context(), uid, id)
	s.audit(r.Context(), &uid, "project.deleted", &id, "", "ok", "")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getMount(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	p, err := s.projectByID(r.Context(), uid, id)
	if errors.Is(err, pgx.ErrNoRows) {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read project")
		return
	}
	writeJSON(w, p.Mount)
}
