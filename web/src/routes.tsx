import { useCallback, useEffect, useState } from "react";
import { Button, Empty } from "@green-on-grey/ui-kit";
import { projectTitle, projectsPath, type Project } from "./lib";
import "./styles.css";

export interface PluginHostContext {
  pluginId: string;
  basePath: string;
  admin: boolean;
  locale: string;
  theme: string;
  user: { id: string; email: string; name: string; isAdmin: boolean };
  navigate: (path: string) => void;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
}

const API = "/api/v1/plugins/projects";

async function request<T>(ctx: PluginHostContext, method: string, path: string, body?: unknown): Promise<T> {
  const res = await ctx.apiFetch(API + path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    const code = data?.error?.code ?? `http_${res.status}`;
    throw new Error(code);
  }
  return data as T;
}

function ProjectsPage({ ctx }: { ctx: PluginHostContext }) {
  const [items, setItems] = useState<Project[]>([]);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await request<Project[]>(ctx, "GET", "/projects"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "load_failed");
    } finally {
      setLoading(false);
    }
  }, [ctx]);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    if (!name.trim()) return;
    setError(null);
    try {
      const created = await request<Project>(ctx, "POST", "/projects", { name });
      setName("");
      setItems((prev) => [created, ...prev]);
      ctx.navigate(projectsPath(created.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "create_failed");
    }
  }

  return (
    <main className="prj-page">
      <header className="prj-head">
        <h1>Проекты</h1>
        <div className="prj-create">
          <input
            className="prj-input"
            value={name}
            maxLength={80}
            placeholder="Название проекта"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void create(); }}
          />
          <Button variant="primary" onClick={() => void create()} disabled={!name.trim()}>Создать</Button>
        </div>
      </header>
      {error && <p className="prj-error" role="alert">{error}</p>}
      {loading ? (
        <p className="prj-muted">Загрузка…</p>
      ) : items.length === 0 ? (
        <Empty icon="box" title="Проектов пока нет" />
      ) : (
        <ul className="prj-list">
          {items.map((p) => (
            <li key={p.id}>
              <button className="prj-item" onClick={() => ctx.navigate(projectsPath(p.id))}>
                <span>{projectTitle(p)}</span>
                {p.instructionsSet && <span className="prj-dot" aria-label="Инструкции заданы" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

function AdminPlaceholder() {
  return (
    <main className="prj-page">
      <header className="prj-head"><h1>Проекты</h1></header>
      <Empty icon="box" title="Настройки и статистика плагина" />
    </main>
  );
}

export default function Routes(ctx: PluginHostContext) {
  return ctx.admin ? <AdminPlaceholder /> : <ProjectsPage ctx={ctx} />;
}
