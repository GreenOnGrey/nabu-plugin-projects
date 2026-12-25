import { useCallback, useEffect, useState } from "react";
import { pluginCall, type PluginHostContext, type Project, type Topic } from "./api";
import { projectTitle } from "./lib";
import "./styles.css";

export default function ChatNav({ ctx }: { ctx: PluginHostContext }) {
  const [items, setItems] = useState<Project[]>([]);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("prj-nav-collapsed") === "1"; } catch { return false; }
  });
  const [topics, setTopics] = useState<Topic[]>([]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const selected = typeof window !== "undefined" ? window.location.pathname.match(/\/plugins\/projects\/([0-9a-f-]{36})/i)?.[1] ?? null : null;

  const load = useCallback(async () => {
    try { setItems(await pluginCall<Project[]>(ctx, "GET", "/projects")); } catch { /* hidden when unavailable */ }
  }, [ctx]);

  useEffect(() => { void load(); }, [load, selected]);
  useEffect(() => {
    if (!selected) { setTopics([]); return; }
    pluginCall<Topic[]>(ctx, "GET", `/projects/${selected}/topics`).then(setTopics).catch(() => setTopics([]));
  }, [ctx, selected]);

  function toggle() {
    setCollapsed((v) => {
      const next = !v;
      try { localStorage.setItem("prj-nav-collapsed", next ? "1" : "0"); } catch { /* private mode */ }
      return next;
    });
  }

  async function create() {
    if (!name.trim()) return;
    try {
      const p = await pluginCall<Project>(ctx, "POST", "/projects", { name });
      setName(""); setCreating(false); await load(); ctx.navigate(`/plugins/projects/${p.id}`);
    } catch { /* error stays in form */ }
  }

  return (
    <div className="prj-nav">
      <div className="prj-nav-head">
        <button className="prj-nav-toggle" onClick={toggle} aria-expanded={!collapsed}>{collapsed ? "▸" : "▾"} Проекты</button>
        <button className="prj-nav-plus" title="Создать проект" onClick={() => setCreating((v) => !v)}>＋</button>
      </div>
      {!collapsed && (
        <>
          {creating && (
            <div className="prj-nav-create">
              <input className="prj-input prj-nav-input" autoFocus placeholder="Название" value={name} maxLength={80}
                onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void create(); if (e.key === "Escape") setCreating(false); }} />
            </div>
          )}
          {items.length === 0 && !creating && <div className="prj-nav-empty">Проектов пока нет</div>}
          {items.map((p) => (
            <div key={p.id}>
              <button className={`prj-nav-item${selected === p.id ? " on" : ""}`} onClick={() => ctx.navigate(`/plugins/projects/${p.id}`)}>
                <span>{selected === p.id ? "▾" : "▸"}</span> {projectTitle(p)}
              </button>
              {selected === p.id && topics.filter((t) => !t.archived).map((t) => (
                <button key={t.id} className="prj-nav-topic" onClick={() => ctx.navigate(`/chat/${t.id}`)}>· {t.title}</button>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
