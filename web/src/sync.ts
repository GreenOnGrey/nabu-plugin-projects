import { CORE_FILES, call, type ChangesPage, type FileEntry, type PluginHostContext, type TreePage } from "./api";

export interface DirHandle {
  name: string;
  values(): AsyncIterable<{ kind: "file" | "directory"; name: string; getFile?: () => Promise<File> } & DirHandle>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<{ getFile(): Promise<File>; createWritable(): Promise<{ write(data: Blob | ArrayBuffer | string): Promise<void>; close(): Promise<void> }> }>;
  removeEntry?(name: string, options?: { recursive?: boolean }): Promise<void>;
  queryPermission?(opts: { mode: "read" | "readwrite" }): Promise<"granted" | "prompt" | "denied">;
  requestPermission?(opts: { mode: "read" | "readwrite" }): Promise<"granted" | "prompt" | "denied">;
}

const DB_NAME = "nabu-projects-sync";
const STORE_HANDLES = "handles";
const STORE_SNAPSHOTS = "snapshots";
const REMOTE_CONCURRENCY = 6;
const SNAPSHOT_INTERVAL_MS = 1500;

interface SnapshotFile {
  revisionId?: string;
  size: number;
  lastModified: number;
}

interface Snapshot {
  cursor?: string;
  files: Record<string, SnapshotFile>;
  /** A fresh mount: local files are the master copy until the first pass completes. */
  fresh?: boolean;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_HANDLES)) db.createObjectStore(STORE_HANDLES);
      if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) db.createObjectStore(STORE_SNAPSHOTS);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(store: string, key: string, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbGet<T>(store: string, key: string): Promise<T | null> {
  const db = await openDb();
  const value = await new Promise<T | null>((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).get(key);
    req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return value;
}

async function idbDelete(store: string, key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export const saveHandle = (projectId: string, handle: DirHandle) => idbPut(STORE_HANDLES, projectId, handle);
export const loadHandle = (projectId: string) => idbGet<DirHandle>(STORE_HANDLES, projectId);
export const loadSnapshot = (projectId: string) => idbGet<Snapshot>(STORE_SNAPSHOTS, projectId);
export const saveSnapshot = (projectId: string, snapshot: Snapshot) => idbPut(STORE_SNAPSHOTS, projectId, snapshot);
/** Starts a fresh mount: the first sync treats the local folder as the master copy. */
export const clearSnapshot = (projectId: string) => idbDelete(STORE_SNAPSHOTS, projectId);

export async function ensurePermission(handle: DirHandle, mode: "read" | "readwrite", request = false): Promise<boolean> {
  if (!handle.queryPermission) return true;
  const current = await handle.queryPermission({ mode });
  if (current === "granted") return true;
  if (!request || !handle.requestPermission) return false;
  return (await handle.requestPermission({ mode })) === "granted";
}

export class SyncAbortError extends Error {
  constructor() {
    super("sync cancelled");
    this.name = "AbortError";
  }
}

export function isSyncAbort(e: unknown): boolean {
  return e instanceof SyncAbortError || (e instanceof DOMException && e.name === "AbortError") ||
    (e instanceof Error && e.name === "AbortError");
}

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  deleted: number;
  skipped: number;
  errors: string[];
  cursor?: string;
}

export interface SyncProgress {
  phase: "scan" | "remote" | "changes" | "upload" | "download" | "delete";
  done: number;
  total?: number;
  path?: string;
}

export interface SyncOptions {
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  onProgress?: (progress: SyncProgress) => void;
}

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw new SyncAbortError();
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Yield to the event loop regularly so scanning a huge directory keeps the UI responsive. */
function createYieldGate(signal?: AbortSignal): () => Promise<void> {
  let steps = 0;
  let last = nowMs();
  return async () => {
    abortIfNeeded(signal);
    steps++;
    const current = nowMs();
    if (steps % 64 === 0 || current - last >= 16) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      abortIfNeeded(signal);
      steps = 0;
      last = nowMs();
    }
  };
}

function progressReporter(onProgress?: (progress: SyncProgress) => void): (progress: SyncProgress, force?: boolean) => void {
  let lastAt = 0;
  let lastDone = -1;
  let lastPhase = "";
  return (progress, force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && progress.phase === lastPhase && now - lastAt < 80 && Math.abs(progress.done - lastDone) < 32) return;
    lastAt = now;
    lastDone = progress.done;
    lastPhase = progress.phase;
    onProgress(progress);
  };
}

async function scanLocal(
  dir: DirHandle,
  prefix: string,
  out: Map<string, File>,
  gate: () => Promise<void>,
  signal: AbortSignal | undefined,
  onScan: (count: number, path: string) => void,
): Promise<Map<string, File>> {
  for await (const entry of dir.values()) {
    abortIfNeeded(signal);
    await gate();
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") {
      await scanLocal(entry as unknown as DirHandle, path, out, gate, signal, onScan);
    } else if (entry.kind === "file" && entry.getFile) {
      try {
        out.set(path, await entry.getFile());
        onScan(out.size, path);
      } catch {
        // Inaccessible file: skip it, the rest of the directory keeps syncing.
      }
    }
  }
  return out;
}

async function listRemote(
  ctx: PluginHostContext,
  projectId: string,
  signal: AbortSignal | undefined,
  gate: () => Promise<void>,
  onProgress: (progress: SyncProgress, force?: boolean) => void,
): Promise<Map<string, FileEntry>> {
  const out = new Map<string, FileEntry>();
  const queued = new Set<string>([""]);
  let level = [""];
  while (level.length > 0) {
    abortIfNeeded(signal);
    await gate();
    const dirs = level;
    level = [];
    for (let start = 0; start < dirs.length; start += REMOTE_CONCURRENCY) {
      abortIfNeeded(signal);
      const chunk = dirs.slice(start, start + REMOTE_CONCURRENCY);
      const pages = await Promise.all(chunk.map(async (dir) => {
        abortIfNeeded(signal);
        const params = new URLSearchParams({ path: dir, showHidden: "true" });
        return call<TreePage>(ctx, "GET", `${CORE_FILES}/${projectId}/tree?${params}`, undefined, undefined, signal);
      }));
      for (const page of pages) {
        for (const item of page.items) {
          if (item.isDir) {
            if (item.path && !queued.has(item.path)) {
              queued.add(item.path);
              level.push(item.path);
            }
          } else {
            out.set(item.path, item);
          }
        }
      }
      await gate();
      onProgress({ phase: "remote", done: out.size }, true);
    }
  }
  return out;
}

async function fetchChanges(ctx: PluginHostContext, projectId: string, cursor: string, signal: AbortSignal | undefined): Promise<ChangesPage> {
  const items: FileEntry[] = [];
  let current = cursor;
  for (let page = 0; page < 100; page++) {
    abortIfNeeded(signal);
    const params = new URLSearchParams({ cursor: current });
    const res = await call<ChangesPage>(ctx, "GET", `${CORE_FILES}/${projectId}/changes?${params}`, undefined, undefined, signal);
    items.push(...res.items);
    if (res.items.length < 500 || res.cursor === current) {
      current = res.cursor || current;
      break;
    }
    current = res.cursor;
  }
  return { items, cursor: current };
}

function conflictPath(path: string, taken: Set<string>): string {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = `${folder}${stem} (конфликт, ${stamp})${ext}`;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${folder}${stem} (конфликт, ${stamp}) (${n})${ext}`;
    n++;
  }
  taken.add(candidate);
  return candidate;
}

async function writeLocal(root: DirHandle, path: string, blob: Blob): Promise<File | null> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
  try {
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function removeLocal(root: DirHandle, path: string): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  if (dir.removeEntry) await dir.removeEntry(parts[parts.length - 1]);
}

async function uploadFile(ctx: PluginHostContext, projectId: string, path: string, file: File | Blob, baseRevision?: string, signal?: AbortSignal): Promise<Response> {
  const params = new URLSearchParams({ path, source: "sync" });
  if (baseRevision) params.set("baseRevision", baseRevision);
  return ctx.apiFetch(`${CORE_FILES}/${projectId}/content?${params}`, {
    method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" }, signal,
  });
}

export function isFreshSnapshot(snapshot: Snapshot | null): boolean {
  return snapshot === null || snapshot.fresh === true;
}

export function shouldDeleteLocalOnTombstone(freshMount: boolean, tombstones: Set<string>, path: string, prevRevision: string | undefined, localUnchanged: boolean): boolean {
  if (freshMount) return false;
  return tombstones.has(path) || Boolean(prevRevision && localUnchanged);
}

export async function syncDirectory(
  ctx: PluginHostContext,
  projectId: string,
  handle: DirHandle,
  mode: "read_only" | "full_access",
  options?: SyncOptions | ((status: string) => void),
): Promise<SyncResult> {
  const opts: SyncOptions = typeof options === "function" ? { onStatus: options } : (options ?? {});
  const { signal, onStatus } = opts;
  const progress = progressReporter(opts.onProgress);
  const res: SyncResult = { uploaded: 0, downloaded: 0, conflicts: 0, deleted: 0, skipped: 0, errors: [] };
  abortIfNeeded(signal);
  const granted = await ensurePermission(handle, mode === "full_access" ? "readwrite" : "read", false);
  if (!granted) {
    res.errors.push("permission_lost");
    return res;
  }
  onStatus?.("Сканирование файлов…");
  const loaded = await loadSnapshot(projectId);
  const freshMount = isFreshSnapshot(loaded);
  const snapshot = loaded ?? { files: {} };
  const prevFiles: Record<string, SnapshotFile> = freshMount ? {} : snapshot.files;
  const baseCursor = freshMount ? "" : (snapshot.cursor ?? "");
  const next: Snapshot = { cursor: baseCursor, files: { ...snapshot.files } };
  const gate = createYieldGate(signal);
  const local = await scanLocal(handle, "", new Map(), gate, signal, (done, path) => progress({ phase: "scan", done, path }));
  abortIfNeeded(signal);
  onStatus?.("Список файлов проекта…");
  const remote = await listRemote(ctx, projectId, signal, gate, progress);
  abortIfNeeded(signal);
  onStatus?.("Проверка изменений…");
  let changes: ChangesPage = { items: [], cursor: baseCursor };
  let changesLoaded = false;
  try {
    changes = await fetchChanges(ctx, projectId, baseCursor, signal);
    changesLoaded = true;
  } catch (e) {
    if (isSyncAbort(e)) throw e;
    /* the tree still gives the current state */
  }
  const tombstones = new Set<string>(freshMount || !changesLoaded ? [] : changes.items.filter((c) => c.deleted).map((c) => c.path));
  const taken = new Set<string>([...local.keys(), ...remote.keys()]);
  const uploadedPaths = new Set<string>();
  let lastSave = Date.now();
  let dirty = false;
  const persist = async (cursor: string, fresh = false) => {
    await saveSnapshot(projectId, { cursor, files: { ...next.files }, ...(fresh ? { fresh: true } : {}) }).catch(() => undefined);
    lastSave = Date.now();
    dirty = false;
  };
  const maybeSave = async () => {
    if (dirty && Date.now() - lastSave >= SNAPSHOT_INTERVAL_MS) await persist(baseCursor, freshMount);
  };
  let completed = false;
  try {
    const localEntries = [...local.entries()];
    for (let index = 0; index < localEntries.length; index++) {
      abortIfNeeded(signal);
      await gate();
      const [path, file] = localEntries[index];
      const prev = prevFiles[path];
      const remoteEntry = remote.get(path);
      const localUnchanged = Boolean(prev && prev.size === file.size && prev.lastModified === file.lastModified);
      // The server has a newer revision while the local copy is unchanged:
      // the remote loop downloads it; uploading the old copy would create a
      // phantom conflict.
      if (remoteEntry && localUnchanged && prev?.revisionId !== remoteEntry.currentRevisionId) {
        res.skipped++;
        progress({ phase: "upload", done: index + 1, total: localEntries.length, path });
        continue;
      }
      if (remoteEntry && !localUnchanged && prev?.revisionId === remoteEntry.currentRevisionId) {
        res.skipped++;
        next.files[path] = { revisionId: remoteEntry.currentRevisionId, size: file.size, lastModified: file.lastModified };
        dirty = true;
        progress({ phase: "upload", done: index + 1, total: localEntries.length, path });
        continue;
      }
      if (remoteEntry && localUnchanged && prev?.revisionId === remoteEntry.currentRevisionId) {
        res.skipped++;
        next.files[path] = { revisionId: remoteEntry.currentRevisionId, size: file.size, lastModified: file.lastModified };
        progress({ phase: "upload", done: index + 1, total: localEntries.length, path });
        continue;
      }
      if (!remoteEntry && shouldDeleteLocalOnTombstone(freshMount, tombstones, path, prev?.revisionId, localUnchanged)) {
        abortIfNeeded(signal);
        await removeLocal(handle, path).catch(() => undefined);
        delete next.files[path];
        res.deleted++;
        dirty = true;
        progress({ phase: "delete", done: index + 1, total: localEntries.length, path });
        await maybeSave();
        continue;
      }
      try {
        const response = await uploadFile(ctx, projectId, path, file, prev?.revisionId, signal);
        if (response.status === 409) {
          res.conflicts++;
          const copyPath = conflictPath(path, taken);
          const copy = await uploadFile(ctx, projectId, copyPath, file, undefined, signal);
          if (copy.ok) {
            const data = await copy.json().catch(() => null);
            res.uploaded++;
            next.files[copyPath] = { revisionId: data?.currentRevisionId, size: file.size, lastModified: file.lastModified };
            dirty = true;
          } else {
            res.errors.push(`${path}: ${copy.status}`);
          }
        } else if (response.ok) {
          const data = await response.json().catch(() => null);
          res.uploaded++;
          uploadedPaths.add(path);
          next.files[path] = { revisionId: data?.currentRevisionId, size: file.size, lastModified: file.lastModified };
          dirty = true;
        } else if (response.status === 403) {
          res.skipped++;
        } else {
          res.errors.push(`${path}: ${response.status}`);
        }
      } catch (e) {
        if (isSyncAbort(e)) throw e;
        res.errors.push(`${path}: ${e instanceof Error ? e.message : "upload_failed"}`);
      }
      progress({ phase: "upload", done: index + 1, total: localEntries.length, path });
      await maybeSave();
    }

    const remoteEntries = [...remote.entries()];
    for (let index = 0; index < remoteEntries.length; index++) {
      abortIfNeeded(signal);
      await gate();
      const [path, entry] = remoteEntries[index];
      const prev = prevFiles[path];
      const localFile = local.get(path);
      if (localFile) {
        if (uploadedPaths.has(path)) {
          progress({ phase: "download", done: index + 1, total: remoteEntries.length, path });
          continue;
        }
        if (prev?.revisionId !== entry.currentRevisionId) {
          const localUnchanged = Boolean(prev && prev.size === localFile.size && prev.lastModified === localFile.lastModified);
          if (localUnchanged || !prev) {
            try {
              const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}`, { signal });
              if (response.ok) {
                const written = await writeLocal(handle, path, await response.blob());
                res.downloaded++;
                next.files[path] = {
                  revisionId: entry.currentRevisionId,
                  size: written?.size ?? entry.size,
                  lastModified: written?.lastModified ?? Date.now(),
                };
                dirty = true;
              }
            } catch (e) {
              if (isSyncAbort(e)) throw e;
              res.errors.push(`${path}: ${e instanceof Error ? e.message : "download_failed"}`);
            }
          }
        }
        progress({ phase: "download", done: index + 1, total: remoteEntries.length, path });
        await maybeSave();
        continue;
      }
      if (prev?.revisionId && !tombstones.has(path)) {
        try {
          const params = new URLSearchParams({ path, source: "sync" });
          if (prev.revisionId) params.set("baseRevision", prev.revisionId);
          const del = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?${params}`, { method: "DELETE", signal });
          if (del.ok || del.status === 404) {
            res.deleted++;
            delete next.files[path];
            dirty = true;
          } else {
            res.errors.push(`${path}: ${del.status}`);
          }
        } catch (e) {
          if (isSyncAbort(e)) throw e;
          res.errors.push(`${path}: ${e instanceof Error ? e.message : "delete_failed"}`);
        }
        progress({ phase: "delete", done: index + 1, total: remoteEntries.length, path });
        await maybeSave();
        continue;
      }
      try {
        const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}`, { signal });
        if (!response.ok) { res.errors.push(`${path}: ${response.status}`); continue; }
        const blob = await response.blob();
        abortIfNeeded(signal);
        const written = await writeLocal(handle, path, blob);
        res.downloaded++;
        next.files[path] = {
          revisionId: entry.currentRevisionId,
          size: written?.size ?? entry.size,
          lastModified: written?.lastModified ?? Date.now(),
        };
        dirty = true;
      } catch (e) {
        if (isSyncAbort(e)) throw e;
        res.errors.push(`${path}: ${e instanceof Error ? e.message : "download_failed"}`);
      }
      progress({ phase: "download", done: index + 1, total: remoteEntries.length, path });
      await maybeSave();
    }
    for (const path of Object.keys(next.files)) {
      if (!remote.has(path) && !local.has(path)) delete next.files[path];
    }
    next.cursor = changes.cursor || next.cursor;
    res.cursor = next.cursor;
    completed = true;
    progress({ phase: "download", done: remoteEntries.length, total: remoteEntries.length }, true);
    return res;
  } finally {
    const keepFresh = freshMount && (!completed || !changesLoaded);
    await persist(completed && !keepFresh ? (changes.cursor || next.cursor || baseCursor) : baseCursor, keepFresh);
  }
}
