package plugin

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
)

func (s *Server) listTopics(w http.ResponseWriter, r *http.Request) {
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
	items, err := s.coreTopics(r.Context(), uid, pid)
	if err != nil {
		errJSON(w, http.StatusServiceUnavailable, "core_unavailable", "topics are unavailable")
		return
	}
	if items == nil {
		items = []coreTopic{}
	}
	writeJSON(w, items)
}

func (s *Server) createTopic(w http.ResponseWriter, r *http.Request) {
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
		Title string `json:"title"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		errJSON(w, http.StatusBadRequest, "bad_request", "invalid JSON")
		return
	}
	title := strings.TrimSpace(in.Title)
	if title == "" || len([]rune(title)) > 120 {
		errJSON(w, http.StatusUnprocessableEntity, "invalid_topic_title", "topic title must be 1..120 characters")
		return
	}
	st, err := s.getSettingsData(r.Context())
	if err != nil {
		errJSON(w, http.StatusInternalServerError, "internal_error", "settings unavailable")
		return
	}
	topics, err := s.coreTopics(r.Context(), uid, pid)
	if err != nil {
		errJSON(w, http.StatusServiceUnavailable, "core_unavailable", "topics are unavailable")
		return
	}
	active := 0
	for _, t := range topics {
		if !t.Archived {
			active++
		}
	}
	if active >= st.MaxActiveTopicsPerProject {
		errJSON(w, http.StatusConflict, "project_topic_limit_exceeded", "active topic limit reached")
		return
	}
	id, err := s.coreCreateTopic(r.Context(), uid, pid, title)
	if err != nil {
		errJSON(w, http.StatusServiceUnavailable, "core_unavailable", "failed to create topic")
		return
	}
	s.audit(r.Context(), &uid, "project.topic.created", &pid, "", "ok", "")
	writeJSONStatus(w, http.StatusCreated, map[string]any{"conversationId": id})
}

func (s *Server) deleteTopic(w http.ResponseWriter, r *http.Request) {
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
	topicID, err := uuid.Parse(chi.URLParam(r, "topicId"))
	if err != nil {
		errJSON(w, http.StatusNotFound, "project_topic_not_found", "topic not found")
		return
	}
	if _, err := s.projectByID(r.Context(), uid, pid); err != nil {
		errJSON(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	if err := s.coreDeleteTopic(r.Context(), uid, pid, topicID); err != nil {
		errJSON(w, http.StatusServiceUnavailable, "core_unavailable", "failed to delete topic")
		return
	}
	s.audit(r.Context(), &uid, "project.topic.deleted", &pid, "", "ok", "")
	w.WriteHeader(http.StatusNoContent)
}
