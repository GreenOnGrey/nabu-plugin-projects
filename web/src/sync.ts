import { CORE_FILES, call, type FileEntry, type PluginHostContext, type TreePage } from "./api";

export interface DirHandle {
  name: string;
  values(): AsyncIterable<{ kind: "file" | "directory"; name: string; getFile?: () => Promise<File> } & DirHandle>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<{ getFile(): Promise<File>; createWritable(): Promise<{ write(data: Blob | ArrayBuffer | string): Promise<void>; close(): Promise<void> }> }>;
  queryPermission?(opts: { mode: "read" | "readwrite" }): Promise<"granted" | "prompt" | "denied">;
  requestPermission?(opts: { mode: "read" | "readwrite" }): Promise<"granted" | "prompt" | "denied">;
}

const DB_NAME = "nabu-projects-sync";
const STORE = "handles";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveHandle(projectId: string, handle: DirHandle): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(handle, projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function loadHandle(projectId: string): Promise<DirHandle | null> {
  const db = await openDb();
  const handle = await new Promise<DirHandle | null>((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(projectId);
    req.onsuccess = () => resolve((req.result as DirHandle | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return handle;
}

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
  skipped: number;
  errors: string[];
}

async function scanLocal(dir: DirHandle, prefix = "", out = new Map<string, File>()): Promise<Map<string, File>> {
  for await (const entry of dir.values()) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === "directory") {
      if (entry.name === ".git" || entry.name === "node_modules") {
        // Still synced when the folder is mounted explicitly, but skip huge dependency trees by default.
        continue;
      }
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

function conflictPath(path: string): string {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
  const slash = path.lastIndexOf("/");
  const folder = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return `${folder}${stem} (конфликт, ${stamp})${ext}`;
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

export async function syncDirectory(ctx: PluginHostContext, projectId: string, handle: DirHandle, mode: "read_only" | "full_access"): Promise<SyncResult> {
  const res: SyncResult = { uploaded: 0, downloaded: 0, conflicts: 0, skipped: 0, errors: [] };
  const granted = await ensurePermission(handle, mode === "full_access" ? "readwrite" : "read", false);
  if (!granted) {
    res.errors.push("permission_lost");
    return res;
  }
  const local = await scanLocal(handle);
  const remote = await listRemote(ctx, projectId);
  for (const [path, file] of local) {
    const existing = remote.get(path);
    if (existing && existing.size === file.size && existing.updatedAt && new Date(existing.updatedAt).getTime() >= file.lastModified) {
      res.skipped++;
      continue;
    }
    try {
      const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}&source=sync`, {
        method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" },
      });
      if (response.status === 409) {
        res.conflicts++;
        const copyPath = conflictPath(path);
        const copy = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(copyPath)}&source=sync`, {
          method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" },
        });
        if (!copy.ok) res.errors.push(`${path}: ${copy.status}`);
        else res.uploaded++;
      } else if (response.ok) {
        res.uploaded++;
      } else if (response.status === 403) {
        res.skipped++;
      } else {
        res.errors.push(`${path}: ${response.status}`);
      }
    } catch (e) {
      res.errors.push(`${path}: ${e instanceof Error ? e.message : "upload_failed"}`);
    }
  }
  for (const path of remote.keys()) {
    if (local.has(path)) continue;
    try {
      const response = await ctx.apiFetch(`${CORE_FILES}/${projectId}/content?path=${encodeURIComponent(path)}`);
      if (!response.ok) { res.errors.push(`${path}: ${response.status}`); continue; }
      await writeLocal(handle, path, await response.blob());
      res.downloaded++;
    } catch (e) {
      res.errors.push(`${path}: ${e instanceof Error ? e.message : "download_failed"}`);
    }
  }
  return res;
}
