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

interface SnapshotFile {
  revisionId?: string;
  size: number;
  lastModified: number;
}

interface Snapshot {
  cursor?: string;
  files: Record<string, SnapshotFile>;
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

export const saveHandle = (projectId: string, handle: DirHandle) => idbPut(STORE_HANDLES, projectId, handle);
export const loadHandle = (projectId: string) => idbGet<DirHandle>(STORE_HANDLES, projectId);
export const loadSnapshot = (projectId: string) => idbGet<Snapshot>(STORE_SNAPSHOTS, projectId);
export const saveSnapshot = (projectId: string, snapshot: Snapshot) => idbPut(STORE_SNAPSHOTS, projectId, snapshot);

export async function ensurePermission(handle: DirHandle, mode: "read" | "readwrite", request = false): Promise<boolean> {
  if (!handle.queryPermission) return true;
  const current = await handle.queryPermission({ mode });
  if (current === "granted") return true;
  if (!request || !handle.requestPermission) return false;
  return (await handle.requestPermission({ mode })) === "granted";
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

async function scanLocal(dir: DirHandle, prefix = "", out = new Map<string, File>()): Promise<Map<string, File>> {
  for await (const entry of dir.values()) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") {
      await scanLocal(entry as unknown as DirHandle, path, out);
    } else if (entry.kind === "file" && entry.getFile) {
      try {
        out.set(path, await entry.getFile());
      } catch {
        // Inaccessible file: skip it, the rest of the directory keeps syncing.
      }
    }
  }
  return out;
}

async function listRemote(ctx: PluginHostContext, projectId: string, path = ""): Promise<Map<string, FileEntry>> {
  const out = new Map<string, FileEntry>();
  const params = new URLSearchParams({ path, showHidden: "true" });
  const page = await call<TreePage>(ctx, "GET", `${CORE_FILES}/${projectId}/tree?${params}`);
  for (const item of page.items) {
    if (item.isDir) {
      for (const [k, v] of await listRemote(ctx, projectId, item.path)) out.set(k, v);
    } else {
      out.set(item.path, item);
    }
  }
  return out;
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

async function writeLocal(root: DirHandle, path: string, blob: Blob): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const file = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const writable = await file.createWritable();
  await writable.write(blob);
  await writable.close();
}

async function removeLocal(root: DirHandle, path: string): Promise<void> {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  if (dir.removeEntry) await dir.removeEntry(parts[parts.length - 1]);
}

async function uploadFile(ctx: PluginHostContext, projectId: string, path: string, file: File | Blob, baseRevision?: string): Promise<Response> {
  const params = new URLSearchParams({ path, source: "sync" });
  if (baseRevision) params.set("baseRevision", baseRevision);
  return ctx.apiFetch(`${CORE_FILES}/${projectId}/content?${params}`, {
    method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" },
  });
}

export async function syncDirectory(ctx: PluginHostContext, projectId: string, handle: DirHandle, mode: "read_only" | "full_access", onStatus?: (status: string) => void): Promise<SyncResult> {
  const res: SyncResult = { uploaded: 0, downloaded: 0, conflicts: 0, deleted: 0, skipped: 0, errors: [] };
  const granted = await ensurePermission(handle, mode === "full_access" ? "readwrite" : "read", false);
  if (!granted) {
    res.errors.push("permission_lost");
    return res;
  }
  onStatus?.("Синхронизация…");
  const snapshot = (await loadSnapshot(projectId)) ?? { files: {} };
  const next: Snapshot = { cursor: snapshot.cursor, files: { ...snapshot.files } };
  const local = await scanLocal(handle);
  const remote = await listRemote(ctx, projectId);
  const taken = new Set<string>([...local.keys(), ...remote.keys()]);
  let changes: ChangesPage = { items: [], cursor: snapshot.cursor ?? "" };
  try {
    changes = await call<ChangesPage>(ctx, "GET", `${CORE_FILES}/${projectId}/changes?cursor=${encodeURIComponent(snapshot.cursor ?? "")}`);
    if (changes.cursor) next.cursor = changes.cursor;
  } catch { /* the tree still gives the current state */ }
  const tombstones = new Set(changes.items.filter((c) => c.deleted).map((c) => c.path));

  for (const [path, file] of local) {
    const prev = snapshot.files[path];
    const remoteEntry = remote.get(path);
    const localUnchanged = Boolean(prev && prev.size === file.size && prev.lastModified === file.lastModified);
    if (remoteEntry && !localUnchanged && prev?.revisionId === remoteEntry.currentRevisionId) {
      res.skipped++;
      next.files[path] = { revisionId: remoteEntry.currentRevisionId, size: file.size, lastModified: file.lastModified };
      continue;
    }
    if (remoteEntry && localUnchanged && prev?.revisionId === remoteEntry.currentRevisionId) {
      res.skipped++;
      next.files[path] = { revisionId: remoteEntry.currentRevisionId, size: file.size, lastModified: file.lastModified };
      continue;
    }
    if (!remoteEntry && (tombstones.has(path) || (prev?.revisionId && localUnchanged))) {
      await removeLocal(handle, path).catch(() => undefined);
      delete next.files[path];
      res.deleted++;
      continue;
    }
    try {
      const response = await uploadFile(ctx, projectId, path, file, prev?.revisionId);
      if (response.status === 409) {
        res.conflicts++;
        const copyPath = conflictPath(path, taken);
        const copy = await uploadFile(ctx, projectId, copyPath, file);
        if (copy.ok) {
          const data = await copy.json().catch(() => null);
          res.uploaded++;
          next.files[copyPath] = { revisionId: data?.currentRevisionId, size: file.size, lastModified: file.lastModified };
        } else {
          res.errors.push(`${path}: ${copy.status}`);
        }
      } else if (response.ok) {
        const data = await response.json().catch(() => null);
        res.uploaded++;
        next.files[path] = { revisionId: data?.currentRevisionId, size: file.size, lastModified: file.lastModified };
      } else if (response.status === 403) {
        res.skipped++;
      } else {
        res.errors.push(`${path}: ${response.status}`);
      }
    } catch (e) {
      res.errors.push(`${path}: ${e instanceof Error ? e.message : "upload_failed"}`);
    }
  }

  for (const [path, entry] of remote) {
    const prev = snapshot.files[path];
    const localFile = local.get(path);
    if (localFile) {
      if (prev?.revisionId !== entry.currentRevisionId) {
        const localUnchanged = Boolean(prev && prev.size === localFile.size && prev.lastModified === localFile.lastModified);
        if (localUnchanged || !prev) {
          try {
            const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}`);
            if (response.ok) {
              await writeLocal(handle, path, await response.blob());
              res.downloaded++;
              next.files[path] = { revisionId: entry.currentRevisionId, size: localFile.size, lastModified: localFile.lastModified };
            }
          } catch (e) {
            res.errors.push(`${path}: ${e instanceof Error ? e.message : "download_failed"}`);
          }
        }
      }
      continue;
    }
    if (prev?.revisionId && !tombstones.has(path)) {
      try {
        const params = new URLSearchParams({ path, source: "sync" });
        if (prev.revisionId) params.set("baseRevision", prev.revisionId);
        const del = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?${params}`, { method: "DELETE" });
        if (del.ok || del.status === 404) {
          res.deleted++;
          delete next.files[path];
        } else {
          res.errors.push(`${path}: ${del.status}`);
        }
      } catch (e) {
        res.errors.push(`${path}: ${e instanceof Error ? e.message : "delete_failed"}`);
      }
      continue;
    }
    try {
      const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}`);
      if (!response.ok) { res.errors.push(`${path}: ${response.status}`); continue; }
      await writeLocal(handle, path, await response.blob());
      res.downloaded++;
      next.files[path] = { revisionId: entry.currentRevisionId, size: entry.size, lastModified: Date.now() };
    } catch (e) {
      res.errors.push(`${path}: ${e instanceof Error ? e.message : "download_failed"}`);
    }
  }
  for (const path of Object.keys(next.files)) {
    if (!remote.has(path) && !local.has(path)) delete next.files[path];
  }
  await saveSnapshot(projectId, next);
  res.cursor = next.cursor;
  return res;
}
