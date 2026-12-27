package plugin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

var errCoreUnavailable = errors.New("core unavailable")

type coreAuditEvent struct {
	Action      string     `json:"action"`
	ProjectID   *uuid.UUID `json:"projectId,omitempty"`
	ActorUserID *uuid.UUID `json:"actorUserId,omitempty"`
	Mode        string     `json:"mode,omitempty"`
	Result      string     `json:"result"`
	ErrorCode   string     `json:"errorCode,omitempty"`
}

func (s *Server) coreDo(ctx context.Context, method, path string, body any, out any) (int, error) {
	if s.cfg.CoreURL == "" || s.cfg.Secret == "" {
		return 0, errCoreUnavailable
	}
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(s.cfg.CoreURL, "/")+path, reader)
	if err != nil {
		return 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.Secret)
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 400 {
		return resp.StatusCode, fmt.Errorf("core %s %s: HTTP %d", method, path, resp.StatusCode)
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return resp.StatusCode, err
		}
	}
	return resp.StatusCode, nil
}

func (s *Server) audit(ctx context.Context, uid *uuid.UUID, action string, projectID *uuid.UUID, mode, result, code string) {
	ev := coreAuditEvent{Action: action, ProjectID: projectID, ActorUserID: uid, Mode: mode, Result: result, ErrorCode: code}
	_, _ = s.coreDo(ctx, http.MethodPost, "/internal/v1/audit", ev, nil)
}

func (s *Server) corePurgeProject(ctx context.Context, uid, pid uuid.UUID) {
	_, _ = s.coreDo(ctx, http.MethodDelete, fmt.Sprintf("/internal/v1/projects/%s/purge?userId=%s", pid, uid), nil, nil)
}

func (s *Server) coreMountConflicts(ctx context.Context, uid, pid uuid.UUID) ([]map[string]any, error) {
	var out struct {
		Conflicts []map[string]any `json:"conflicts"`
	}
	_, err := s.coreDo(ctx, http.MethodGet,
		fmt.Sprintf("/internal/v1/projects/%s/mount-conflicts?userId=%s", pid, uid), nil, &out)
	if err != nil {
		return nil, err
	}
	return out.Conflicts, nil
}

type coreFileState struct {
	ProjectID   uuid.UUID `json:"projectId"`
	MountMode   string    `json:"mountMode"`
	MountStatus string    `json:"mountStatus"`
	Files       []struct {
		Path             string `json:"path"`
		Name             string `json:"name"`
		IsDir            bool   `json:"isDir"`
		Size             int64  `json:"size"`
		ReadonlyForAgent bool   `json:"readonlyForAgent"`
	} `json:"files"`
}

func (s *Server) coreFileState(ctx context.Context, uid, pid uuid.UUID) (*coreFileState, error) {
	var out coreFileState
	_, err := s.coreDo(ctx, http.MethodGet,
		fmt.Sprintf("/internal/v1/projects/%s/file-state?userId=%s", pid, uid), nil, &out)
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Server) coreSetWorkspaceState(ctx context.Context, uid, pid uuid.UUID, mode, status string, pausedByAdmin bool) {
	_, _ = s.coreDo(ctx, http.MethodPut, fmt.Sprintf("/internal/v1/projects/%s/workspace-state?userId=%s", pid, uid),
		map[string]any{"mode": mode, "status": status, "pausedByAdmin": pausedByAdmin}, nil)
}

func (s *Server) coreStorageUsageByUser(ctx context.Context) map[string]int64 {
	out := map[string]int64{}
	var answer struct {
		Users map[string]int64 `json:"users"`
	}
	if _, err := s.coreDo(ctx, http.MethodGet, "/internal/v1/projects/storage-usage/users", nil, &answer); err != nil {
		return out
	}
	if answer.Users != nil {
		return answer.Users
	}
	return out
}

func (s *Server) coreStorageUsage(ctx context.Context) (int64, error) {
	var out struct {
		BytesUsed int64 `json:"bytesUsed"`
	}
	_, err := s.coreDo(ctx, http.MethodGet, "/internal/v1/projects/storage-usage", nil, &out)
	if err != nil {
		return 0, err
	}
	return out.BytesUsed, nil
}

type coreTopic struct {
	ID            uuid.UUID  `json:"id"`
	Title         string     `json:"title"`
	Archived      bool       `json:"archived"`
	LastMessageAt *time.Time `json:"lastMessageAt,omitempty"`
	UnreadCount   int        `json:"unreadCount"`
	Busy          bool       `json:"busy,omitempty"`
}

func (s *Server) coreTopics(ctx context.Context, uid, pid uuid.UUID) ([]coreTopic, error) {
	var out []coreTopic
	_, err := s.coreDo(ctx, http.MethodGet, fmt.Sprintf("/internal/v1/projects/%s/topics?userId=%s", pid, uid), nil, &out)
	return out, err
}

func (s *Server) coreDeleteTopic(ctx context.Context, uid, pid, topicID uuid.UUID) error {
	_, err := s.coreDo(ctx, http.MethodDelete, fmt.Sprintf("/internal/v1/projects/%s/topics/%s?userId=%s", pid, topicID, uid), nil, nil)
	return err
}

func (s *Server) coreEmails(ctx context.Context, ids []uuid.UUID) map[string]string {
	out := map[string]string{}
	if len(ids) == 0 {
		return out
	}
	rawIDs := make([]string, 0, len(ids))
	for _, id := range ids {
		rawIDs = append(rawIDs, id.String())
	}
	var answer struct {
		Emails map[string]string `json:"emails"`
	}
	if _, err := s.coreDo(ctx, http.MethodPost, "/internal/v1/plugins/projects/users/emails",
		map[string]any{"userIds": rawIDs}, &answer); err != nil {
		return out
	}
	if answer.Emails != nil {
		return answer.Emails
	}
	return out
}
