import { useCallback, useEffect, useState } from "react";
import { Icon } from "@green-on-grey/ui-kit";
import { pluginCall, type PluginHostContext, type Project, type Topic } from "./api";
import { projectTitle, relativeTime } from "./lib";
import "./styles.css";

type ChatNavProps = PluginHostContext & { conversationId?: string | null; projectId?: string | null };

export default function ChatNav(ctx: ChatNavProps) {
  const [items, setItems] = useState<Project[]>([]);
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("prj-nav-collapsed") === "1"; } catch { return false; }
  });
  const [topics, setTopics] = useState<Topic[]>([]);
  const [expanded, setExpanded] = useState<string | null>(() =>
    ctx.pathname.match(/\/plugins\/projects\/([0-9a-f-]{36})/i)?.[1] ?? ctx.projectId ?? null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const routeProject = ctx.pathname.match(/\/plugins\/projects\/([0-9a-f-]{36})/i)?.[1] ?? null;
  const activeProject = routeProject ?? ctx.projectId ?? null;
  const currentChat = ctx.pathname.match(/^\/chat\/([0-9a-f-]{36})/i)?.[1] ?? null;

  const load = useCallback(async () => {
    try { setItems(await pluginCall<Project[]>(ctx, "GET", "/projects")); } catch { /* hidden when unavailable */ }
  }, [ctx.apiFetch, ctx.user.id]);

  useEffect(() => { void load(); }, [load, expanded]);
  useEffect(() => {
    if (activeProject) setExpanded(activeProject);
  }, [activeProject]);
  const loadTopics = useCallback(async () => {
    if (!expanded) { setTopics([]); return; }
    try { setTopics(await pluginCall<Topic[]>(ctx, "GET", `/projects/${expanded}/topics`)); } catch { setTopics([]); }
  }, [ctx.apiFetch, ctx.user.id, expanded]);
  useEffect(() => { void loadTopics(); }, [loadTopics]);
  useEffect(() => {
    const refresh = (e: Event) => {
      const pid = (e as CustomEvent<string | undefined>).detail;
      if (pid && expanded && pid !== expanded) return;
      void load();
      void loadTopics();
    };
    window.addEventListener("prj-topics-changed", refresh);
    return () => window.removeEventListener("prj-topics-changed", refresh);
  }, [expanded, load, loadTopics]);

  function toggleProject(id: string) {
    setExpanded((cur) => cur === id ? null : id);
  }

  function openProject(id: string) {
    setExpanded(id);
    ctx.navigate(`/plugins/projects/${id}`);
  }

  function setCollapsedState(next: boolean) {
    setCollapsed(next);
    try { localStorage.setItem("prj-nav-collapsed", next ? "1" : "0"); } catch { /* private mode */ }
  }

  function toggle() {
    setCollapsedState(!collapsed);
  }

  function openCreate() {
    setCreateError(null);
    if (collapsed) {
      setCollapsedState(false);
      setCreating(true);
      return;
    }
    setCreating((v) => !v);
  }

  async function create() {
    if (!name.trim() || pending) return;
    setPending(true);
    setCreateError(null);
    try {
      const p = await pluginCall<Project>(ctx, "POST", "/projects", { name: name.trim() });
      setName(""); setCreating(false); await load(); setExpanded(p.id); ctx.navigate(`/plugins/projects/${p.id}`);
    } catch (e) {
      const code = (e as { code?: string }).code;
      setCreateError(code === "project_name_taken" ? "Проект с таким названием уже есть" : code === "project_limit_exceeded" ? "Достигнут лимит проектов" : code === "invalid_project_name" ? "Название от 1 до 80 символов" : "Не удалось создать проект");
    } finally { setPending(false); }
  }

  return (
    <div className="prj-nav">
      <div className="prj-nav-head">
        <button className="prj-nav-toggle" onClick={toggle} aria-expanded={!collapsed}>{collapsed ? "▸" : "▾"} Проекты</button>
        <button className="prj-nav-plus" title="Создать проект" onClick={openCreate}>＋</button>
      </div>
      {!collapsed && (
        <>
          {creating && (
            <form className="prj-nav-create" onSubmit={(e) => { e.preventDefault(); void create(); }}>
              <input className="prj-input prj-nav-input" autoFocus placeholder="Название и Enter" value={name} maxLength={80}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") { setCreating(false); setCreateError(null); }
                  if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void create(); }
                }} />
              {createError && <div className="prj-error" style={{ marginTop: 4 }}>{createError}</div>}
            </form>
          )}
          {items.length === 0 && !creating && <div className="prj-nav-empty">Проектов пока нет</div>}
          {items.map((p) => (
            <div key={p.id}>
              <div className={`prj-nav-item${activeProject === p.id ? " on" : ""}`}>
                <button className="prj-nav-item-toggle" aria-expanded={expanded === p.id} onClick={() => toggleProject(p.id)}>
                  <span>{expanded === p.id ? "▾" : "▸"}</span>
                  <span className="prj-nav-name">{projectTitle(p)}</span>
                </button>
                <button className="prj-nav-open" title="Открыть проект" aria-label="Открыть проект" onClick={() => openProject(p.id)}>
                  <Icon name="folder" size={14} />
                </button>
              </div>
              {expanded === p.id && topics.filter((t) => !t.archived).map((t) => {
                const when = relativeTime(t.lastMessageAt, ctx.locale);
                return (
                  <div key={t.id} className="prj-nav-sub">
                    <button className={`it${currentChat === t.id ? " on" : ""}`} onClick={() => ctx.navigate(`/chat/${t.id}`)}>
                      <Icon name="msg2" size={16} />
                      <span className="nm">{t.title || "Без названия"}</span>
                      {!!t.unreadCount && <span className="unread">{t.unreadCount}</span>}
                      {when && <span className="sub">{when}</span>}
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
