import { useCallback, useEffect, useState } from "react";
import { Button, Empty, Loading, Modal } from "@green-on-grey/ui-kit";
import AdminPage from "./AdminPage";
import ProjectPage from "./ProjectPage";
import { ApiError, pluginCall, type PluginHostContext, type Project } from "./api";
import { projectTitle, projectsPath } from "./lib";
import "./styles.css";

function currentProjectId(): string | null {
  if (typeof window === "undefined") return null;
  const m = window.location.pathname.match(/\/plugins\/projects\/([0-9a-f-]{36})/i);
  return m ? m[1] : null;
}

function ProjectsPage({ ctx, onOpen }: { ctx: PluginHostContext; onOpen: (id: string) => void }) {
  const [items, setItems] = useState<Project[]>([]);
  const [name, setName] = useState("");
  const [modal, setModal] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await pluginCall<Project[]>(ctx, "GET", "/projects"));
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "load_failed");
    } finally {
      setLoading(false);
    }
  }, [ctx]);

  useEffect(() => { void load(); }, [load]);

  async function create() {
    if (!name.trim()) return;
    setError(null);
    try {
      const created = await pluginCall<Project>(ctx, "POST", "/projects", { name });
      setName("");
      setModal(false);
      onOpen(created.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "create_failed");
    }
  }

  return (
    <main className="prj-page">
      <header className="prj-head">
        <h1>Проекты</h1>
        <span className="prj-grow" />
        <Button variant="primary" onClick={() => { setError(null); setName(""); setModal(true); }}>+ Создать проект</Button>
      </header>
      {error && <p className="prj-error" role="alert">{error}</p>}
      {loading ? <Loading /> : items.length === 0 ? <Empty icon="box" title="Проектов пока нет" /> : (
        <ul className="prj-list">
          {items.map((p) => (
            <li key={p.id}>
              <button className="prj-item" onClick={() => onOpen(p.id)}>
                <span>{projectTitle(p)}</span>
                {p.instructionsSet && <span className="prj-dot" aria-label="Инструкции заданы" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {modal && (
        <Modal title="Новый проект" onClose={() => setModal(false)} footer={<><Button onClick={() => setModal(false)}>Отмена</Button><Button variant="primary" onClick={() => void create()} disabled={!name.trim()}>Создать</Button></>}>
          <label className="prj-label">Название</label>
          <input className="prj-input prj-w100" autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void create(); }} />
          {error && <p className="prj-error">{error}</p>}
        </Modal>
      )}
    </main>
  );
}

export default function Routes(ctx: PluginHostContext) {
  const [selected, setSelected] = useState<string | null>(() => currentProjectId());
  useEffect(() => {
    function onPop() { setSelected(currentProjectId()); }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  if (ctx.admin) return <AdminPage ctx={ctx} />;
  if (selected) {
    return <ProjectPage key={selected} ctx={ctx} projectId={selected} onBack={() => { setSelected(null); ctx.navigate("/plugins/projects"); }} />;
  }
  return <ProjectsPage ctx={ctx} onOpen={(id) => { setSelected(id); ctx.navigate(projectsPath(id)); }} />;
}
