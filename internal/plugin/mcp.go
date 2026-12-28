package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// mcpTools lists the MCP tools with the JSON schemas of their arguments.
// MCP clients require an object inputSchema on every tool; omitting it makes
// the whole tool list of the Nabu MCP server unusable (FTR.NAB.PRJ-0001 R18,
// qa PRJ-85).
func mcpTools() []map[string]any {
	projectID := map[string]any{
		"type":        "string",
		"description": "Project id; defaults to the current topic project",
	}
	schema := func(props map[string]any, required ...string) map[string]any {
		s := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			s["required"] = required
		}
		return s
	}
	readOnly := map[string]any{"readOnlyHint": true}
	return []map[string]any{
		{
			"name":        "project_info",
			"description": "Show the current project of the topic (projectId is optional and defaults to the topic project), its mount mode and existing files with read-only flags. Call it before creating or editing any project file and reuse the exact existing path and name.",
			"inputSchema": schema(map[string]any{"projectId": projectID}),
			"annotations": readOnly,
		},
		{
			"name":        "project_memory_search",
			"description": "Full-text search of project facts; projectId defaults to the current topic project",
			"inputSchema": schema(map[string]any{
				"query":     map[string]any{"type": "string", "description": "Search words; empty returns all facts"},
				"limit":     map[string]any{"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
				"offset":    map[string]any{"type": "integer", "minimum": 0, "default": 0},
				"projectId": projectID,
			}),
			"annotations": readOnly,
		},
		{
			"name":        "project_memory_add",
			"description": "Add a project fact; projectId defaults to the current topic project",
			"inputSchema": schema(map[string]any{
				"text":      map[string]any{"type": "string", "minLength": 1, "maxLength": 1000, "description": "The durable fact to remember"},
				"projectId": projectID,
			}, "text"),
		},
		{
			"name":        "project_memory_update",
			"description": "Update a project fact with version check; projectId defaults to the current topic project",
			"inputSchema": schema(map[string]any{
				"factId":    map[string]any{"type": "string", "description": "Id of the fact from project_memory_search"},
				"text":      map[string]any{"type": "string", "minLength": 1, "maxLength": 1000, "description": "The new text of the fact"},
				"version":   map[string]any{"type": "integer", "description": "Version returned by project_memory_search"},
				"projectId": projectID,
			}, "factId", "text", "version"),
		},
	}
}

type mcpArgs struct {
	ProjectID      string `json:"projectId"`
	Query          string `json:"query"`
	Text           string `json:"text"`
	FactID         string `json:"factId"`
	Version        int    `json:"version"`
	Limit          int    `json:"limit"`
	Offset         int    `json:"offset"`
	ConversationID string `json:"conversationId"`
	MessageID      string `json:"messageId"`
}

func (s *Server) mcpToolCall(ctx context.Context, c *CoreClaims, name string, raw json.RawMessage) (string, int, error) {
	if c == nil {
		return "", -32001, errors.New("unauthorized")
	}
	uid, err := uuid.Parse(c.Uid)
	if err != nil {
		return "", -32001, errors.New("unauthorized")
	}
	var in mcpArgs
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &in); err != nil {
			return "", -32602, errors.New("invalid arguments")
		}
	}
	pid, err := resolveMCPProject(in.ProjectID, c.Project)
	if err != nil {
		return "", -32602, err
	}
	if c.Conv != "" {
		in.ConversationID = c.Conv
	}
	var one int
	if err := s.pool.QueryRow(ctx, `SELECT 1 FROM projects WHERE id = $1 AND user_id = $2`, pid, uid).Scan(&one); err != nil {
		return "", -32004, errors.New("project not found")
	}
	switch name {
	case "project_memory_search":
		return s.mcpSearch(ctx, uid, pid, in)
	case "project_memory_add":
		return s.mcpAdd(ctx, uid, pid, in)
	case "project_memory_update":
		return s.mcpUpdate(ctx, uid, pid, in)
	case "project_info":
		p, err := s.projectByID(ctx, uid, pid)
		if err != nil {
			return "", -32004, errors.New("project not found")
		}
		out := map[string]any{
			"projectId": p.ID, "name": p.Name, "path": ".projects/" + p.ID.String() + "/",
			"mountMode": p.Mount.Mode, "mountStatus": p.Mount.Status, "files": []any{},
		}
		if fs, err := s.coreFileState(ctx, uid, pid); err == nil && fs != nil {
			out["mountMode"], out["mountStatus"], out["files"] = fs.MountMode, fs.MountStatus, fs.Files
		}
		return marshalMCP(out)
	default:
		return "", -32601, fmt.Errorf("unknown tool %s", name)
	}
}

// resolveMCPProject resolves the project of a tool call: the topic project
// from the signed token is authoritative when present, while an explicit
// projectId is required only outside a project topic.
func resolveMCPProject(inID, claimProject string) (uuid.UUID, error) {
	inID = strings.TrimSpace(inID)
	claimProject = strings.TrimSpace(claimProject)
	if claimProject != "" {
		cp, err := uuid.Parse(claimProject)
		if err != nil {
			return uuid.Nil, errors.New("projectId is required")
		}
		if inID != "" {
			ip, err := uuid.Parse(inID)
			if err != nil {
				return uuid.Nil, errors.New("invalid projectId")
			}
			if ip != cp {
				return uuid.Nil, errors.New("projectId must be the current topic project")
			}
		}
		return cp, nil
	}
	if inID == "" {
		return uuid.Nil, errors.New("projectId is required")
	}
	pid, err := uuid.Parse(inID)
	if err != nil {
		return uuid.Nil, errors.New("invalid projectId")
	}
	return pid, nil
}

func marshalMCP(v any) (string, int, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", -32603, err
	}
	return string(raw), 0, nil
}

func (s *Server) mcpSearch(ctx context.Context, uid, pid uuid.UUID, in mcpArgs) (string, int, error) {
	limit := in.Limit
	if limit < 1 || limit > 100 {
		limit = 20
	}
	offset := in.Offset
	if offset < 0 {
		offset = 0
	}
	where := `project_id = $1 AND user_id = $2`
	order := `pinned DESC, updated_at DESC`
	args := []any{pid, uid}
	if tsq := buildTSQuery(in.Query); tsq != "" {
		where += ` AND search_vector @@ to_tsquery('russian', $3)`
		args = append(args, tsq)
		order = `ts_rank_cd(search_vector, to_tsquery('russian', $3)) DESC, pinned DESC, updated_at DESC`
	}
	var total int
	_ = s.pool.QueryRow(ctx, `SELECT count(*) FROM project_facts WHERE `+where, args...).Scan(&total)
	args = append(args, limit, offset)
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`SELECT id, project_id, text, version, pinned, created_by_kind, updated_by_kind,
		source_conversation_id, source_message_id, created_at, updated_at
		FROM project_facts WHERE %s ORDER BY %s LIMIT $%d OFFSET $%d`, where, order, len(args)-1, len(args)), args...)
	if err != nil {
		return "", -32603, err
	}
	defer rows.Close()
	items := make([]Fact, 0)
	for rows.Next() {
		f, err := scanFact(rows)
		if err != nil {
			return "", -32603, err
		}
		items = append(items, *f)
	}
	s.markSourceAvailability(ctx, uid, pid, items)
	return marshalMCP(FactPage{Items: items, Total: total, Limit: limit, Offset: offset})
}

func (s *Server) mcpAdd(ctx context.Context, uid, pid uuid.UUID, in mcpArgs) (string, int, error) {
	text, ok := normalizeFactText(in.Text)
	if !ok {
		return "", -32602, errors.New("fact text must be 1..1000 characters")
	}
	key := factTextKey(text)
	var existing uuid.UUID
	if err := s.pool.QueryRow(ctx, `SELECT id FROM project_facts WHERE project_id = $1 AND text_key = $2`, pid, key).Scan(&existing); err == nil {
		f, err := s.factByID(ctx, uid, pid, existing)
		if err != nil {
			return "", -32603, err
		}
		f.Duplicate = true
		return marshalMCP(f)
	}
	var count int
	_ = s.pool.QueryRow(ctx, `SELECT count(*) FROM project_facts WHERE project_id = $1`, pid).Scan(&count)
	if count >= 500 {
		return "", -32009, errors.New("project_facts_limit_exceeded")
	}
	var conv, msg *uuid.UUID
	if id, err := uuid.Parse(in.ConversationID); err == nil {
		conv = &id
	}
	if id, err := uuid.Parse(in.MessageID); err == nil {
		msg = &id
	}
	var id uuid.UUID
	err := s.pool.QueryRow(ctx, `INSERT INTO project_facts (project_id, user_id, text, text_key, search_vector,
		created_by_kind, updated_by_kind, source_conversation_id, source_message_id)
		VALUES ($1, $2, $3, $4, project_fact_search_vector($3), 'agent', 'agent', $5, $6) RETURNING id`,
		pid, uid, text, key, conv, msg).Scan(&id)
	if err != nil {
		return "", -32603, err
	}
	f, err := s.factByID(ctx, uid, pid, id)
	if err != nil {
		return "", -32603, err
	}
	return marshalMCP(f)
}

func (s *Server) mcpUpdate(ctx context.Context, uid, pid uuid.UUID, in mcpArgs) (string, int, error) {
	fid, err := uuid.Parse(in.FactID)
	if err != nil {
		return "", -32602, errors.New("factId is required")
	}
	text, ok := normalizeFactText(in.Text)
	if !ok {
		return "", -32602, errors.New("fact text must be 1..1000 characters")
	}
	var version int
	var pinned bool
	err = s.pool.QueryRow(ctx, `SELECT version, pinned FROM project_facts WHERE id = $1 AND project_id = $2 AND user_id = $3`, fid, pid, uid).Scan(&version, &pinned)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", -32004, errors.New("fact_not_found")
	}
	if err != nil {
		return "", -32603, err
	}
	if version != in.Version {
		return "", -32010, errors.New("fact_version_conflict")
	}
	_, err = s.pool.Exec(ctx, `UPDATE project_facts SET text = $1, text_key = $2, version = version + 1,
		updated_by_kind = 'agent', updated_at = now() WHERE id = $3`, text, factTextKey(text), fid)
	if err != nil {
		return "", -32603, err
	}
	f, err := s.factByID(ctx, uid, pid, fid)
	if err != nil {
		return "", -32603, err
	}
	return marshalMCP(f)
}
