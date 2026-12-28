package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type Fact struct {
	ID                   uuid.UUID  `json:"id"`
	ProjectID            uuid.UUID  `json:"projectId"`
	Text                 string     `json:"text"`
	Version              int        `json:"version"`
	Pinned               bool       `json:"pinned"`
	CreatedByKind        string     `json:"createdByKind"`
	UpdatedByKind        string     `json:"updatedByKind"`
	SourceConversationID *uuid.UUID `json:"sourceConversationId"`
	SourceMessageID      *uuid.UUID `json:"sourceMessageId"`
	SourceAvailable      bool       `json:"sourceAvailable"`
	CreatedAt            time.Time  `json:"createdAt"`
	UpdatedAt            time.Time  `json:"updatedAt"`
	Snippet              *string    `json:"snippet,omitempty"`
	Duplicate            bool       `json:"duplicate,omitempty"`
}

type FactPage struct {
	Items  []Fact `json:"items"`
	Total  int    `json:"total"`
	Limit  int    `json:"limit"`
	Offset int    `json:"offset"`
}

func factTextKey(text string) string {
	return strings.ToLower(strings.Join(strings.Fields(text), " "))
}

func normalizeFactText(text string) (string, bool) {
	t := strings.TrimSpace(text)
	if t == "" || utf8.RuneCountInString(t) > 1000 {
		return "", false
	}
	return t, true
}

func buildTSQuery(q string) string {
	words := strings.Fields(strings.ToLower(strings.ReplaceAll(kbTrim(q), "ё", "е")))
	if len(words) == 0 {
		return ""
	}
	parts := make([]string, 0, len(words))
	for i, w := range words {
		w = strings.ReplaceAll(w, "'", "")
		if w == "" {
			continue
		}
		if i == len(words)-1 {
			parts = append(parts, w+":*")
		} else {
			parts = append(parts, w)
		}
	}
	return strings.Join(parts, " & ")
}

func kbTrim(s string) string { return strings.TrimSpace(s) }

func scanFact(row pgx.Row) (*Fact, error) {
	var f Fact
	var conv, msg *uuid.UUID
	err := row.Scan(&f.ID, &f.ProjectID, &f.Text, &f.Version, &f.Pinned,
		&f.CreatedByKind, &f.UpdatedByKind, &conv, &msg, &f.CreatedAt, &f.UpdatedAt)
	if err != nil {
		return nil, err
	}
	f.SourceConversationID, f.SourceMessageID = conv, msg
	// A fact with a source is available until the core confirms that its
	// conversation was deleted; facts added by the user have no source.
	f.SourceAvailable = conv != nil
	return &f, nil
}

// markSourceAvailability marks a source conversation as unavailable only when
// the core confirms that it is gone from the project's topics (deleted), so an
// active or archived chat never shows «Источник удалён» (FTR.NAB.PRJ-0001 R17).
func (s *Server) markSourceAvailability(ctx context.Context, uid, pid uuid.UUID, facts []Fact) {
	need := false
	for i := range facts {
		if facts[i].SourceConversationID == nil {
			facts[i].SourceAvailable = false
			continue
		}
		need = true
	}
	if !need {
		return
	}
	topics, err := s.coreTopics(ctx, uid, pid)
	if err != nil {
		// The core is unreachable: do not claim that a live source is deleted.
		for i := range facts {
			if facts[i].SourceConversationID != nil {
				facts[i].SourceAvailable = true
			}
		}
		return
	}
	available := make(map[uuid.UUID]bool, len(topics))
	for _, t := range topics {
		available[t.ID] = true
	}
	for i := range facts {
		if id := facts[i].SourceConversationID; id != nil {
			facts[i].SourceAvailable = available[*id]
		}
	}
}

func (s *Server) registerMemoryRoutes(r chi.Router) {
	r.Get("/projects/{id}/memory", s.searchFacts)
	r.Post("/projects/{id}/memory", s.addFact)
	r.Patch("/projects/{id}/memory/{factId}", s.updateFact)
	r.Delete("/projects/{id}/memory/{factId}", s.deleteFact)
	r.Put("/projects/{id}/memory/{factId}/pin", s.pinFact)
	r.Delete("/projects/{id}/memory/{factId}/pin", s.unpinFact)
}

func (s *Server) factProject(r *http.Request) (uuid.UUID, uuid.UUID, bool) {
	uid, err := currentUser(r.Context())
	if err != nil {
		return uuid.Nil, uuid.Nil, false
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		return uid, uuid.Nil, false
	}
	var one int
	if err := s.pool.QueryRow(r.Context(), `SELECT 1 FROM projects WHERE id = $1 AND user_id = $2`, pid, uid).Scan(&one); err != nil {
		return uid, pid, false
	}
	return uid, pid, true
}

func (s *Server) searchFacts(w http.ResponseWriter, r *http.Request) {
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
	var one int
	if err := s.pool.QueryRow(r.Context(), `SELECT 1 FROM projects WHERE id = $1 AND user_id = $2`, pid, uid).Scan(&one); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if _, err := fmt.Sscan(raw, &limit); err != nil || limit < 1 || limit > 100 {
			limit = 20
		}
	}
	offset := 0
	if raw := r.URL.Query().Get("offset"); raw != "" {
		_, _ = fmt.Sscan(raw, &offset)
		if offset < 0 {
			offset = 0
		}
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	order := `pinned DESC, updated_at DESC`
	args := []any{pid, uid}
	where := `project_id = $1 AND user_id = $2`
	if tsq := buildTSQuery(q); tsq != "" {
		where += ` AND search_vector @@ to_tsquery('russian', $3)`
		args = append(args, tsq)
		order = `ts_rank_cd(search_vector, to_tsquery('russian', $3)) DESC, pinned DESC, updated_at DESC`
	}
	var total int
	if err := s.pool.QueryRow(r.Context(), `SELECT count(*) FROM project_facts WHERE `+where, args...).Scan(&total); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "search failed")
		return
	}
	args = append(args, limit, offset)
	rows, err := s.pool.Query(r.Context(), fmt.Sprintf(`SELECT id, project_id, text, version, pinned, created_by_kind, updated_by_kind,
		source_conversation_id, source_message_id, created_at, updated_at
		FROM project_facts WHERE %s ORDER BY %s LIMIT $%d OFFSET $%d`, where, order, len(args)-1, len(args)), args...)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "search failed")
		return
	}
	defer rows.Close()
	items := make([]Fact, 0)
	for rows.Next() {
		f, err := scanFact(rows)
		if err != nil {
			errJSON(w, http.StatusInternalServerError, "internal_error", "search failed")
			return
		}
		items = append(items, *f)
	}
	s.markSourceAvailability(r.Context(), uid, pid, items)
	writeJSON(w, FactPage{Items: items, Total: total, Limit: limit, Offset: offset})
}

func (s *Server) addFact(w http.ResponseWriter, r *http.Request) {
	uid, pid, ok := s.factProject(r)
	if !ok {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	var in struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	text, ok := normalizeFactText(in.Text)
	if !ok {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_fact_text", "fact text must be 1..1000 characters")
		return
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	defer tx.Rollback(r.Context())
	var one int
	if err := tx.QueryRow(r.Context(), `SELECT 1 FROM projects WHERE id = $1 AND user_id = $2 FOR UPDATE`, pid, uid).Scan(&one); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	key := factTextKey(text)
	var existing uuid.UUID
	if err := tx.QueryRow(r.Context(), `SELECT id FROM project_facts WHERE project_id = $1 AND text_key = $2`, pid, key).Scan(&existing); err == nil {
		f, _ := s.factByID(r.Context(), uid, pid, existing)
		if f != nil {
			f.Duplicate = true
			writeJSONStatus(w, http.StatusCreated, f)
			return
		}
	}
	var count int
	_ = tx.QueryRow(r.Context(), `SELECT count(*) FROM project_facts WHERE project_id = $1`, pid).Scan(&count)
	if count >= 500 {
		errJSON(w, http.StatusConflict, "project_facts_limit_exceeded", "project has reached the fact limit")
		return
	}
	var id uuid.UUID
	err = tx.QueryRow(r.Context(), `INSERT INTO project_facts (project_id, user_id, text, text_key, search_vector, created_by_kind, updated_by_kind)
		VALUES ($1, $2, $3, $4, project_fact_search_vector($3), 'user', 'user') RETURNING id`, pid, uid, text, key).Scan(&id)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to save fact")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to save fact")
		return
	}
	f, err := s.factByID(r.Context(), uid, pid, id)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to read fact")
		return
	}
	writeJSONStatus(w, http.StatusCreated, f)
}

func (s *Server) factByID(ctx context.Context, uid, projectID, factID uuid.UUID) (*Fact, error) {
	f, err := scanFact(s.pool.QueryRow(ctx, `SELECT id, project_id, text, version, pinned, created_by_kind, updated_by_kind,
		source_conversation_id, source_message_id, created_at, updated_at
		FROM project_facts WHERE id = $1 AND project_id = $2`, factID, projectID))
	if err != nil {
		return nil, err
	}
	items := []Fact{*f}
	s.markSourceAvailability(ctx, uid, projectID, items)
	return &items[0], nil
}

func (s *Server) updateFact(w http.ResponseWriter, r *http.Request) {
	uid, pid, ok := s.factProject(r)
	if !ok {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "factId"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
		return
	}
	var in struct {
		Text    string `json:"text"`
		Version int    `json:"version"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	text, ok := normalizeFactText(in.Text)
	if !ok {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_fact_text", "fact text must be 1..1000 characters")
		return
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	defer tx.Rollback(r.Context())
	var pinned bool
	var version int
	var currentText string
	err = tx.QueryRow(r.Context(), `SELECT text, version, pinned FROM project_facts WHERE id = $1 AND project_id = $2 AND user_id = $3 FOR UPDATE`, fid, pid, uid).Scan(&currentText, &version, &pinned)
	if errors.Is(err, pgx.ErrNoRows) {
		errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
		return
	}
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "database error")
		return
	}
	if version != in.Version {
		errJSON(w, http.StatusConflict, "fact_version_conflict", "fact was changed")
		return
	}
	if pinned && utf8.RuneCountInString(text) > 4000 {
		errJSON(w, http.StatusConflict, "pinned_limit_exceeded", "pinned facts are limited to 4000 characters")
		return
	}
	_, err = tx.Exec(r.Context(), `UPDATE project_facts SET text = $1, text_key = $2, version = version + 1, updated_at = now()
		WHERE id = $3`, text, factTextKey(text), fid)
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update fact")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update fact")
		return
	}
	f, _ := s.factByID(r.Context(), uid, pid, fid)
	writeJSON(w, f)
}

func (s *Server) deleteFact(w http.ResponseWriter, r *http.Request) {
	uid, pid, ok := s.factProject(r)
	if !ok {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "factId"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
		return
	}
	tag, err := s.pool.Exec(r.Context(), `DELETE FROM project_facts WHERE id = $1 AND project_id = $2 AND user_id = $3`, fid, pid, uid)
	if err != nil || tag.RowsAffected() == 0 {
		errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) pinFact(w http.ResponseWriter, r *http.Request) {
	s.setPinned(w, r, true)
}
func (s *Server) unpinFact(w http.ResponseWriter, r *http.Request) {
	s.setPinned(w, r, false)
}

func (s *Server) setPinned(w http.ResponseWriter, r *http.Request, pin bool) {
	uid, pid, ok := s.factProject(r)
	if !ok {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	fid, err := uuid.Parse(chi.URLParam(r, "factId"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
		return
	}
	if pin {
		var count, chars int
		var text string
		err = s.pool.QueryRow(r.Context(), `SELECT text FROM project_facts WHERE id = $1 AND project_id = $2 AND user_id = $3`, fid, pid, uid).Scan(&text)
		if err != nil {
			errJSON(w, http.StatusNotFound, "fact_not_found", "fact not found")
			return
		}
		_ = s.pool.QueryRow(r.Context(), `SELECT count(*), coalesce(sum(char_length(text)),0) FROM project_facts WHERE project_id = $1 AND pinned AND id <> $2`, pid, fid).Scan(&count, &chars)
		if count+1 > 20 || chars+utf8.RuneCountInString(text) > 4000 {
			errJSON(w, http.StatusConflict, "pinned_limit_exceeded", "pinned facts are limited to 20 facts and 4000 characters")
			return
		}
	}
	if _, err := s.pool.Exec(r.Context(), `UPDATE project_facts SET pinned = $1, updated_at = now() WHERE id = $2 AND project_id = $3`, pin, fid, pid); err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "failed to update fact")
		return
	}
	f, _ := s.factByID(r.Context(), uid, pid, fid)
	writeJSON(w, f)
}
