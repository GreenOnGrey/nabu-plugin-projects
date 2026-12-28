package plugin

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
)

const statsSnapshotSchedule = "15 0 * * *"

type corePluginJob struct {
	ID       uuid.UUID  `json:"id"`
	Kind     string     `json:"kind"`
	UserID   *uuid.UUID `json:"userId,omitempty"`
	Schedule *string    `json:"schedule,omitempty"`
	State    string     `json:"state"`
}

// reconcileStatsJob keeps one recurring system job in the core scheduler that
// takes the daily statistics snapshot (FTR.NAB.PRJ-0001 tech §6). A job missing
// from the core is created again; a job left in error or paused is activated;
// duplicate live jobs would snapshot the same day twice.
func (s *Server) reconcileStatsJob(ctx context.Context) {
	if s.cfg.CoreURL == "" || s.cfg.Secret == "" {
		return
	}
	base := "/internal/v1/plugins/" + pluginID + "/jobs"
	var out struct {
		Items []corePluginJob `json:"items"`
	}
	if _, err := s.coreDo(ctx, http.MethodGet, base+"?kind=projects.stats_snapshot", nil, &out); err != nil {
		slog.WarnContext(ctx, "projects stats job list", "err", err)
		return
	}
	var chosen *corePluginJob
	for i := range out.Items {
		j := &out.Items[i]
		if j.Kind != "projects.stats_snapshot" || j.State == "cancelled" || j.State == "done" {
			continue
		}
		if j.UserID != nil && *j.UserID != uuid.Nil {
			continue
		}
		if j.State != "active" {
			if chosen == nil {
				chosen = j
			}
			continue
		}
		if chosen != nil && chosen.State == "active" {
			// A second live job: cancel it so one day is snapshotted once.
			_, _ = s.coreDo(ctx, http.MethodDelete, base+"/"+j.ID.String(), nil, nil)
			continue
		}
		chosen = j
	}
	if chosen == nil {
		_, err := s.coreDo(ctx, http.MethodPost, base, map[string]any{
			"kind": "projects.stats_snapshot", "schedule": statsSnapshotSchedule, "payload": map[string]any{},
		}, nil)
		if err != nil {
			slog.WarnContext(ctx, "projects stats job create", "err", err)
		}
		return
	}
	switch {
	case chosen.State != "active":
		if _, err := s.coreDo(ctx, http.MethodPatch, base+"/"+chosen.ID.String(), map[string]any{"state": "active"}, nil); err != nil {
			slog.WarnContext(ctx, "projects stats job activate", "job", chosen.ID, "err", err)
		}
	case chosen.Schedule == nil || *chosen.Schedule != statsSnapshotSchedule:
		if _, err := s.coreDo(ctx, http.MethodPatch, base+"/"+chosen.ID.String(), map[string]any{
			"schedule": statsSnapshotSchedule,
		}, nil); err != nil {
			slog.WarnContext(ctx, "projects stats job reschedule", "job", chosen.ID, "err", err)
		}
	}
}

// statsJobLoop reconciles the snapshot job on startup and then once a minute.
func (s *Server) statsJobLoop(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		s.reconcileStatsJob(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
