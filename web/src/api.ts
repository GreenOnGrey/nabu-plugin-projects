export interface PluginHostContext {
  pluginId: string;
  basePath: string;
  pathname: string;
  admin: boolean;
  locale: string;
  theme: string;
  previewOffice?: boolean;
  user: { id: string; email: string; name: string; isAdmin: boolean };
  navigate: (path: string) => void;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  apiUrl: (path: string) => string;
  onEvent?: (type: string, handler: (data: unknown) => void) => () => void;
}

export const API = "/api/v1/plugins/projects";
export const CORE_FILES = "/api/v1/project-files";

export interface Project {
  id: string;
  name: string;
  instructions?: string | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  topicCount: number;
  activeTopicCount: number;
  factCount: number;
  instructionsSet: boolean;
  mount: Mount;
}

export interface Mount {
  projectId: string;
  status: string;
  mode: "read_only" | "full_access";
  activeClientId?: string | null;
  leaseExpiresAt?: string | null;
  lastSyncAt?: string | null;
  errorCode?: string | null;
  conflictCount: number;
}

export interface Fact {
  id: string;
  projectId: string;
  text: string;
  version: number;
  pinned: boolean;
  createdByKind: "user" | "agent";
  updatedByKind: "user" | "agent";
  sourceConversationId?: string | null;
  sourceMessageId?: string | null;
  sourceAvailable: boolean;
  createdAt: string;
  updatedAt: string;
  snippet?: string | null;
  duplicate?: boolean;
}

export interface FactPage {
  items: Fact[];
  total: number;
  limit: number;
  offset: number;
}

export interface Topic {
  id: string;
  title: string;
  archived: boolean;
  lastMessageAt?: string | null;
  unreadCount?: number;
  busy?: boolean;
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  revision: number;
  currentRevisionId?: string;
  origin: "local" | "cloud";
  readonlyForAgent: boolean;
  conflict?: boolean;
  deleted?: boolean;
  updatedAt: string;
  children?: FileEntry[];
}

export interface ChangesPage {
  items: FileEntry[];
  cursor: string;
}

export interface TreePage {
  items: FileEntry[];
  totalBytes: number;
  totalFiles: number;
}

export interface Limits {
  maxProjects: number;
  maxActiveTopicsPerProject: number;
  mountingEnabled: boolean;
  fullAccessEnabled: boolean;
}

export interface Settings {
  maxProjects: number;
  maxActiveTopicsPerProject: number;
  mountingEnabled: boolean;
  fullAccessEnabled: boolean;
}

export interface StatsUser {
  userId: string;
  email: string;
  projects: number;
  activeTopics: number;
  bytesUsed: number;
  lastActivityAt: string;
}

export interface Stats {
  days: number;
  points: { day: string; projectsCount: number; bytesUsed: number }[];
  current: { day: string; projectsCount: number; bytesUsed: number };
  users: StatsUser[];
}

export class ApiError extends Error {
  code: string;
  status: number;
  data?: unknown;
  constructor(code: string, status: number, data?: unknown) {
    super(code);
    this.code = code;
    this.status = status;
    this.data = data;
  }
}

export async function call<T>(ctx: PluginHostContext, method: string, path: string, body?: unknown, headers?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await ctx.apiFetch(path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    const code = data?.error?.code ?? `http_${res.status}`;
    throw new ApiError(code, res.status, data);
  }
  return data as T;
}

export function pluginCall<T>(ctx: PluginHostContext, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const base = ctx.admin ? "/admin/api/v1/plugins/projects" : API;
  return call<T>(ctx, method, base + path, body, headers);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} Б`;
  const units = ["КБ", "МБ", "ГБ", "ТБ"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toLocaleString("ru-RU", { maximumFractionDigits: 1 })} ${units[i]}`;
}

export function formatDate(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}
