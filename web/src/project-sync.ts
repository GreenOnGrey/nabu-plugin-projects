import { useEffect, useRef } from "react";
import { ApiError, pluginCall, type PluginHostContext, type Project } from "./api";
import { ensurePermission, isSyncAbort, loadHandle, syncDirectory, type SyncOptions, type SyncProgress, type SyncResult } from "./sync";
import { SyncScheduler } from "./sync-scheduler";

export interface MountedSyncOutcome {
  result?: SyncResult;
  permissionLost?: boolean;
  leaseBusy?: boolean;
}

/** Runs one background sync pass for an active mount: renews the lease, checks
 * the browser permission and syncs the stored directory handle. */
export async function syncMountedProject(ctx: PluginHostContext, project: Project, options: SyncOptions): Promise<MountedSyncOutcome> {
  const { signal } = options;
  const handle = await loadHandle(project.id).catch(() => null);
  if (!handle || signal?.aborted) return {};
  const permissionMode = project.mount.mode === "full_access" ? "readwrite" : "read";
  if (!(await ensurePermission(handle, permissionMode, false))) return { permissionLost: true };
  if (signal?.aborted) return {};
  const clientId = localStorage.getItem("prj-sync-client") ?? crypto.randomUUID();
  localStorage.setItem("prj-sync-client", clientId);
  try {
    await pluginCall(ctx, "PUT", `/projects/${project.id}/mount`, {
      clientId, mode: project.mount.mode, confirmFullAccess: project.mount.mode === "full_access",
    });
  } catch (e) {
    if (e instanceof ApiError && e.code === "sync_lease_busy") return { leaseBusy: true };
    /* other lease renewal failures are best-effort; sync still retries next tick */
  }
  if (signal?.aborted) return {};
  const result = await syncDirectory(ctx, project.id, handle, project.mount.mode, options);
  return { result };
}

export interface ProjectMountSyncHandlers {
  onStatus?: (status: string) => void;
  onProgress?: (progress: SyncProgress) => void;
  onOutcome?: (outcome: MountedSyncOutcome) => void;
  onError?: (error: unknown) => void;
}

/** Keeps a mounted project syncing while the calling component is in the
 * project context: timer, focus, manual trigger and space.state events share
 * one single-flight scheduler, and leaving the component cancels it. */
export function useProjectMountSync(ctx: PluginHostContext, project: Project | null | undefined, handlers: ProjectMountSyncHandlers = {}) {
  const latest = useRef({ ctx, project, handlers });
  latest.current = { ctx, project, handlers };
  const schedulerRef = useRef<SyncScheduler | null>(null);
  const status = project?.mount.status;
  const mode = project?.mount.mode;

  useEffect(() => {
    if (!project || status !== "active") return;
    const scheduler = new SyncScheduler(async (signal) => {
      const current = latest.current;
      if (!current.project) return;
      const outcome = await syncMountedProject(current.ctx, current.project, {
        signal,
        onStatus: (s) => { if (!signal.aborted) current.handlers.onStatus?.(s); },
        onProgress: (p) => { if (!signal.aborted) current.handlers.onProgress?.(p); },
      });
      if (!signal.aborted) current.handlers.onOutcome?.(outcome);
    }, (err) => {
      if (!isSyncAbort(err)) latest.current.handlers.onError?.(err);
    });
    schedulerRef.current = scheduler;
    scheduler.trigger(0);
    const timer = window.setInterval(() => scheduler.trigger(0), 45000);
    const onFocus = () => scheduler.trigger(0);
    const onPageHide = () => scheduler.abort();
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onPageHide);
    const offEvent = latest.current.ctx.onEvent?.("space.state", () => scheduler.trigger(150));
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onPageHide);
      offEvent?.();
      scheduler.stop();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [ctx.apiFetch, ctx.onEvent, project, status, mode]);

  return {
    triggerNow: () => schedulerRef.current?.trigger(0),
    abort: () => schedulerRef.current?.abort() ?? Promise.resolve(),
    stop: () => schedulerRef.current?.stop(),
  };
}
