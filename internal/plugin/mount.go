package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const syncLeaseTTL = 120 * time.Second

type mountStart struct {
	ClientID           string `json:"clientId"`
	Mode               string `json:"mode"`
	KeepBothOnConflict bool   `json:"keepBothOnConflict"`
	ConfirmFullAccess  bool   `json:"confirmFullAccess"`
}

func validMountMode(mode string) bool {
	return mode == "read_only" || mode == "full_access"
}

func mountFromRow(pid uuid.UUID, mode, status string, client *string, lease, last *time.Time, code *string) Mount {
	return Mount{
		ProjectID: pid, Mode: mode, Status: status, ActiveClientID: client,
		LeaseExpiresAt: lease, LastSyncAt: last, ErrorCode: code,
	}
}

func (s *Server) readMount(ctx context.Context, pid uuid.UUID) (*Mount, error) {
	m := Mount{ProjectID: pid, Mode: "read_only", Status: "none"}
	var mode, status string
	var client *string
	var lease, last *time.Time
	var code *string
	err := s.pool.QueryRow(ctx, `SELECT mode, status, active_client_id, lease_expires_at, last_sync_at, error_code
		FROM project_mounts WHERE project_id = $1`, pid).Scan(&mode, &status, &client, &lease, &last, &code)
	if errors.Is(err, pgx.ErrNoRows) {
		return &m, nil
	}
	if err != nil {
		return nil, err
	}
	out := mountFromRow(pid, mode, status, client, lease, last, code)
	return &out, nil
}

func (s *Server) startMount(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in mountStart
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	if in.Mode == "" {
		in.Mode = "read_only"
	}
	if !validMountMode(in.Mode) {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_mount_mode", "unknown mount mode")
		return
	}
	if _, err := s.projectByID(r.Context(), uid, pid); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	st, err := s.getSettingsData(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	if !st.MountingEnabled {
		errJSON(w, http.StatusConflict, "mount_disabled", "mounting is disabled by administrator")
		return
	}
	if in.Mode == "full_access" && !st.FullAccessEnabled {
		errJSON(w, http.StatusConflict, "full_access_disabled", "full access is disabled by administrator")
		return
	}
	if in.Mode == "full_access" && !in.ConfirmFullAccess {
		errJSON(w, http.StatusConflict, "full_access_confirmation_required", "full access requires confirmation")
		return
	}
	if !in.KeepBothOnConflict {
		if conflicts, err := s.coreMountConflicts(r.Context(), uid, pid); err == nil && len(conflicts) > 0 {
			writeJSONStatus(w, http.StatusConflict, map[string]any{
				"error": map[string]any{"code": "mount_conflicts", "message": "files with the same paths differ"}, "conflicts": conflicts,
			})
			return
		}
	}
	if in.ClientID == "" {
		in.ClientID = "web"
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	defer tx.Rollback(r.Context())
	var status, mode string
	var client *string
	var lease *time.Time
	err = tx.QueryRow(r.Context(), `SELECT status, mode, active_client_id, lease_expires_at FROM project_mounts WHERE project_id = $1 FOR UPDATE`, pid).Scan(&status, &mode, &client, &lease)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	if client != nil && *client != in.ClientID && lease != nil && lease.After(time.Now()) && status != "none" {
		errJSON(w, http.StatusConflict, "sync_lease_busy", "another tab is syncing this project")
		return
	}
	expires := time.Now().Add(syncLeaseTTL)
	_, err = tx.Exec(r.Context(), `INSERT INTO project_mounts (project_id, mode, status, active_client_id, lease_expires_at, error_code, updated_at)
		VALUES ($1, $2, 'active', $3, $4, NULL, now())
		ON CONFLICT (project_id) DO UPDATE SET mode = EXCLUDED.mode, status = 'active',
			active_client_id = EXCLUDED.active_client_id, lease_expires_at = EXCLUDED.lease_expires_at,
			error_code = NULL, updated_at = now()`, pid, in.Mode, in.ClientID, expires)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to start mount")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to start mount")
		return
	}
	if status != "active" || mode != in.Mode {
		s.coreSetWorkspaceState(r.Context(), uid, pid, in.Mode, "active", false)
	}
	s.audit(r.Context(), &uid, "project.mount.started", &pid, in.Mode, "ok", "")
	m, _ := s.readMount(r.Context(), pid)
	writeJSONStatus(w, http.StatusCreated, m)
}

func (s *Server) stopMount(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	p, err := s.projectByID(r.Context(), uid, pid)
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	_, err = s.pool.Exec(r.Context(), `UPDATE project_mounts SET status = 'none', active_client_id = NULL,
		lease_expires_at = NULL, error_code = NULL, updated_at = now() WHERE project_id = $1`, pid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to stop mount")
		return
	}
	s.coreSetWorkspaceState(r.Context(), uid, pid, p.Mount.Mode, "none", false)
	s.audit(r.Context(), &uid, "project.mount.stopped", &pid, p.Mount.Mode, "ok", "")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) changeMountMode(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if _, err := s.projectByID(r.Context(), uid, pid); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in struct {
		Mode              string `json:"mode"`
		ConfirmFullAccess bool   `json:"confirmFullAccess"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	if !validMountMode(in.Mode) {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_mount_mode", "unknown mount mode")
		return
	}
	st, err := s.getSettingsData(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	if !st.MountingEnabled {
		errJSON(w, http.StatusConflict, "mount_disabled", "mounting is disabled by administrator")
		return
	}
	if in.Mode == "full_access" && !st.FullAccessEnabled {
		errJSON(w, http.StatusConflict, "full_access_disabled", "full access is disabled by administrator")
		return
	}
	cur, err := s.readMount(r.Context(), pid)
	if err != nil || cur.Status == "none" {
		errJSON(w, http.StatusNotFound, "mount_not_found", "project is not mounted")
		return
	}
	if in.Mode == "full_access" && !in.ConfirmFullAccess {
		errJSON(w, http.StatusConflict, "full_access_confirmation_required", "full access requires confirmation")
		return
	}
	_, err = s.pool.Exec(r.Context(), `UPDATE project_mounts SET mode = $1, status = 'active', updated_at = now() WHERE project_id = $2`, in.Mode, pid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to change mount mode")
		return
	}
	if in.Mode == "read_only" && cur.Status == "paused_by_admin" {
		_, _ = s.pool.Exec(r.Context(), `UPDATE project_mounts SET status = 'active', updated_at = now() WHERE project_id = $1`, pid)
	}
	s.coreSetWorkspaceState(r.Context(), uid, pid, in.Mode, "active", false)
	s.audit(r.Context(), &uid, "project.mount.mode_changed", &pid, in.Mode, "ok", "")
	m, _ := s.readMount(r.Context(), pid)
	writeJSON(w, m)
}

func (s *Server) syncLease(w http.ResponseWriter, r *http.Request) {
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if _, err := s.projectByID(r.Context(), uid, pid); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in struct {
		ClientID string `json:"clientId"`
		Takeover bool   `json:"takeover"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil || in.ClientID == "" {
		errJSON(w, http.StatusBadRequest, "bad_request", "clientId is required")
		return
	}
	cur, err := s.readMount(r.Context(), pid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	if cur.ActiveClientID != nil && *cur.ActiveClientID != in.ClientID && cur.LeaseExpiresAt != nil && cur.LeaseExpiresAt.After(time.Now()) && cur.Status != "none" && !in.Takeover {
		errJSON(w, http.StatusConflict, "sync_lease_busy", "another tab is syncing this project")
		return
	}
	expires := time.Now().Add(syncLeaseTTL)
	_, err = s.pool.Exec(r.Context(), `UPDATE project_mounts SET active_client_id = $1, lease_expires_at = $2,
		status = CASE WHEN status = 'none' THEN 'active' ELSE status END, updated_at = now() WHERE project_id = $3`, in.ClientID, expires, pid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	m, _ := s.readMount(r.Context(), pid)
	writeJSON(w, map[string]any{"projectId": m.ProjectID, "clientId": in.ClientID, "expiresAt": expires, "mount": m})
}

func (s *Server) setWorkspaceState(w http.ResponseWriter, r *http.Request) {
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in struct {
		Mode          string `json:"mode"`
		Status        string `json:"status"`
		PausedByAdmin bool   `json:"pausedByAdmin"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	status := in.Status
	if in.PausedByAdmin {
		status = "paused_by_admin"
	}
	_, _ = s.pool.Exec(r.Context(), `UPDATE project_mounts SET status = COALESCE(NULLIF($1,''), status), updated_at = now() WHERE project_id = $2`, status, pid)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) binding(w http.ResponseWriter, r *http.Request) {
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	uidRaw := r.URL.Query().Get("userId")
	if uidRaw == "" && claimsFrom(r.Context()) != nil {
		uidRaw = claimsFrom(r.Context()).Uid
	}
	uid, err := uuid.Parse(uidRaw)
	if err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "userId is required")
		return
	}
	var one int
	err = s.pool.QueryRow(r.Context(), `SELECT 1 FROM projects WHERE id = $1 AND user_id = $2`, pid, uid).Scan(&one)
	writeJSON(w, map[string]any{"projectId": pid, "userId": uid, "available": err == nil})
}

func (s *Server) agentContext(w http.ResponseWriter, r *http.Request) {
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	uidRaw := r.URL.Query().Get("userId")
	if uidRaw == "" && claimsFrom(r.Context()) != nil {
		uidRaw = claimsFrom(r.Context()).Uid
	}
	uid, err := uuid.Parse(uidRaw)
	if err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "userId is required")
		return
	}
	p, err := s.projectByID(r.Context(), uid, pid)
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	rows, err := s.pool.Query(r.Context(), `SELECT id, project_id, text, version, pinned, created_by_kind, updated_by_kind,
		source_conversation_id, source_message_id, created_at, updated_at
		FROM project_facts WHERE project_id = $1 AND user_id = $2 AND pinned ORDER BY updated_at DESC`, pid, uid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read facts")
		return
	}
	defer rows.Close()
	facts := make([]Fact, 0)
	for rows.Next() {
		f, err := scanFact(rows)
		if err == nil {
			facts = append(facts, *f)
		}
	}
	s.markSourceAvailability(r.Context(), uid, pid, facts)
	instructions := ""
	if p.Instructions != nil {
		instructions = *p.Instructions
	}
	writeJSON(w, map[string]any{
		"projectId": p.ID, "name": p.Name, "path": ".projects/" + p.ID.String() + "/",
		"mountMode": p.Mount.Mode, "mountStatus": p.Mount.Status,
		"instructions": instructions, "pinnedFacts": facts,
	})
}

func (s *Server) projectNames(w http.ResponseWriter, r *http.Request) {
	var in struct {
		IDs []uuid.UUID `json:"ids"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	uid, err := currentUser(r.Context())
	if err != nil {
		errJSON(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	out := map[string]string{}
	if len(in.IDs) == 0 {
		writeJSON(w, out)
		return
	}
	rows, err := s.pool.Query(r.Context(), `SELECT id, name FROM projects WHERE user_id = $1 AND id = ANY($2)`, uid, in.IDs)
	if err != nil {
		writeJSON(w, out)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var name string
		if rows.Scan(&id, &name) == nil {
			out[id.String()] = name
		}
	}
	writeJSON(w, out)
}

func (s *Server) coreCreateTopic(ctx context.Context, uid, pid uuid.UUID, title string) (uuid.UUID, error) {
	var out struct {
		ConversationID uuid.UUID `json:"conversationId"`
	}
	_, err := s.coreDo(ctx, http.MethodPost, fmt.Sprintf("/internal/v1/projects/%s/topics?userId=%s", pid, uid),
		map[string]any{"title": title}, &out)
	return out.ConversationID, err
}
