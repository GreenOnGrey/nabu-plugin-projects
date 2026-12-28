import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Checkbox, Empty, FileTree, Icon, Loading, Modal, Switch, type FileTreeItem } from "@green-on-grey/ui-kit";
import { AttachmentPreview, previewIcon, previewKind, type ChatAttachment } from "@green-on-grey/ui-kit/chat";
import {
  ApiError, CORE_FILES, call, formatDate, pluginCall,
  type Fact, type FactPage, type FileEntry, type Limits, type Mount, type PluginHostContext, type Project, type Topic, type TreePage,
} from "./api";
import { projectTitle } from "./lib";
import { loadProjectOfficePreview } from "./preview";
import { clearSnapshot, ensurePermission, loadHandle, saveHandle, type DirHandle, type SyncProgress, type SyncResult } from "./sync";
import { useProjectMountSync } from "./project-sync";

type Tab = "files" | "instructions" | "memory";

const DEFAULT_LIMITS: Limits = {
  maxProjects: 20,
  maxActiveTopicsPerProject: 10,
  mountingEnabled: true,
  fullAccessEnabled: false,
};

const PERMISSION_LOST_STATUS = "Нет доступа к каталогу. Синхронизируйте его заново или отмонтируйте.";

export default function ProjectPage({ ctx, projectId, onBack }: { ctx: PluginHostContext; projectId: string; onBack: () => void }) {
  const [project, setProject] = useState<Project | null>(null);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [limits, setLimits] = useState<Limits>(DEFAULT_LIMITS);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>("files");
  const [edit, setEdit] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [fileCount, setFileCount] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteName, setDeleteName] = useState("");
  const [newTopic, setNewTopic] = useState<string | null>(null);
  const [topicError, setTopicError] = useState<string | null>(null);
  const [deletingTopic, setDeletingTopic] = useState<Topic | null>(null);
  const [unsavedExit, setUnsavedExit] = useState(false);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [syncStatusError, setSyncStatusError] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const [reloadSignal, setReloadSignal] = useState(0);
  const reportMountError = (code: string | null) => {
    if (code === "permission_lost") {
      setMountError(null);
      setSyncStatusError(true);
      setSyncStatus(PERMISSION_LOST_STATUS);
      return;
    }
    setMountError(code);
  };

  useEffect(() => {
    if (!ctx.onEvent) return;
    let timer: number | undefined;
    const off = ctx.onEvent("space.state", () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        setReloadSignal((v) => v + 1);
      }, 180);
    });
    return () => {
      off();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [ctx.onEvent, projectId]);

  const sync = useProjectMountSync(ctx, project, {
    onStatus: (s) => { setSyncStatusError(false); setSyncStatus(s); },
    onProgress: (p) => { setSyncStatusError(false); setSyncStatus(progressText(p)); },
    onOutcome: (outcome) => {
      if (outcome.leaseBusy) {
        setSyncStatusError(false);
        setSyncStatus("Синхронизация идёт в другой вкладке");
        return;
      }
      if (outcome.permissionLost) {
        reportMountError("permission_lost");
        return;
      }
      if (!outcome.result) return;
      const res = outcome.result;
      if (res.errors[0] === "permission_lost") {
        reportMountError("permission_lost");
        return;
      }
      setMountError(null);
      setSyncStatusError(false);
      if (res.errors.length) setMountError(res.errors[0]);
      setSyncStatus(`Загружено ${res.uploaded}, скачано ${res.downloaded}, конфликтов ${res.conflicts}`);
      if (syncChanged(res)) setReloadSignal((v) => v + 1);
    },
    onError: (err) => {
      const code = err instanceof Error ? err.message : "sync_failed";
      if (code === "permission_lost") {
        reportMountError(code);
        return;
      }
      setSyncStatusError(false);
      setMountError(code);
      setSyncStatus(null);
    },
  });

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [p, t, files, lim] = await Promise.all([
        pluginCall<Project>(ctx, "GET", `/projects/${projectId}`),
        pluginCall<Topic[]>(ctx, "GET", `/projects/${projectId}/topics`).catch(() => [] as Topic[]),
        call<TreePage>(ctx, "GET", `${CORE_FILES}/${projectId}/tree?showHidden=true`).catch(() => null),
        pluginCall<Limits>(ctx, "GET", "/limits").catch(() => DEFAULT_LIMITS),
      ]);
      setProject(p);
      setNameDraft(p.name);
      setTopics(t);
      setFileCount(files?.totalFiles ?? 0);
      setLimits(lim);
    } catch (e) {
      setError(e instanceof Error ? e.message : "load_failed");
    } finally {
      setLoading(false);
    }
  }, [ctx.apiFetch, ctx.admin, projectId]);

  useEffect(() => { void load(); }, [load]);

  const activeTopics = useMemo(() => topics.filter((t) => !t.archived), [topics]);
  const archivedTopics = useMemo(() => topics.filter((t) => t.archived), [topics]);

  async function saveName() {
    if (!project) return;
    try {
      const p = await pluginCall<Project>(ctx, "PATCH", `/projects/${projectId}`, { name: nameDraft });
      setProject(p);
      setNameDraft(p.name);
      setEdit(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "rename_failed");
    }
  }

  async function removeProject() {
    try {
      await pluginCall(ctx, "DELETE", `/projects/${projectId}`);
      ctx.navigate("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "delete_failed");
    }
  }

  async function createTopic() {
    const title = (newTopic ?? "").trim();
    if (!title) return;
    setTopicError(null);
    try {
      const res = await pluginCall<{ conversationId: string }>(ctx, "POST", `/projects/${projectId}/topics`, { title });
      setNewTopic(null);
      window.dispatchEvent(new CustomEvent("prj-topics-changed", { detail: projectId }));
      ctx.navigate(`/chat/${res.conversationId}`);
    } catch (e) {
      setTopicError(e instanceof ApiError ? e.code : "create_failed");
    }
  }

  async function removeTopic(topicId: string) {
    try {
      await pluginCall(ctx, "DELETE", `/projects/${projectId}/topics/${topicId}`);
      setTopics((prev) => prev.filter((t) => t.id !== topicId));
      window.dispatchEvent(new CustomEvent("prj-topics-changed", { detail: projectId }));
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "delete_failed");
    }
  }

  function toggleEdit() {
    if (edit && project && nameDraft.trim() !== project.name) {
      setUnsavedExit(true);
      return;
    }
    setEdit((v) => !v);
    if (project) setNameDraft(project.name);
  }

  if (loading) return <main className="prj-page"><Loading /></main>;
  if (!project) return <main className="prj-page"><Empty icon="box" title="Проект не найден" /><Button onClick={onBack}>К проектам</Button></main>;

  return (
    <main className="prj-page">
      <header className="prj-project-head">
        {edit ? (
          <>
            <input className="prj-input prj-title-input" value={nameDraft} maxLength={80} onChange={(e) => setNameDraft(e.target.value)} />
            <Button variant="primary" size="sm" onClick={() => void saveName()}>Сохранить</Button>
            <span className="prj-grow" />
            <button className="btn sm prj-iconbtn prj-iconbtn-on" title="Выйти из редактирования" aria-label="Выйти из редактирования" onClick={toggleEdit}><Icon name="edit" size={15} /></button>
            <button className="btn sm prj-iconbtn prj-iconbtn-danger" title="Удалить проект" aria-label="Удалить проект" onClick={() => setConfirmDelete(true)}><Icon name="trash" size={15} /></button>
          </>
        ) : (
          <>
            <h1>{projectTitle(project)}</h1>
            <span className="prj-grow" />
            <button className="btn sm prj-iconbtn" title="Редактировать проект" aria-label="Редактировать проект" onClick={toggleEdit}><Icon name="edit" size={15} /></button>
          </>
        )}
      </header>
      {error && <p className="prj-error" role="alert">{error}</p>}

      <section className="prj-block">
        <div className="prj-tabs" role="tablist">
          <button role="tab" aria-selected={tab === "files"} className={tab === "files" ? "on" : ""} onClick={() => setTab("files")}>Файлы</button>
          <button role="tab" aria-selected={tab === "instructions"} className={tab === "instructions" ? "on" : ""} onClick={() => setTab("instructions")}>Инструкции</button>
          <button role="tab" aria-selected={tab === "memory"} className={tab === "memory" ? "on" : ""} onClick={() => setTab("memory")}>Память <span className="prj-badge">{project.factCount}</span></button>
        </div>
        {tab === "files" && (
          <FilesTab
            ctx={ctx} project={project} limits={limits} onProject={setProject} onFileCount={setFileCount}
            syncStatus={syncStatus} syncStatusError={syncStatusError} mountError={mountError} reloadSignal={reloadSignal}
            onSyncStatus={setSyncStatus} onSyncError={setSyncStatusError} onMountError={reportMountError}
            onSyncTriggered={sync.triggerNow} onSyncAbort={sync.abort} onSyncStop={sync.stop}
          />
        )}
        {tab === "instructions" && <InstructionsTab ctx={ctx} project={project} onProject={setProject} />}
        {tab === "memory" && <MemoryTab ctx={ctx} project={project} onProject={setProject} />}
      </section>

      <section className="prj-block">
        <div className="prj-block-head">
          <b>Темы проекта</b>
          <span className="prj-badge">{activeTopics.length} из {limits.maxActiveTopicsPerProject}</span>
          <span className="prj-grow" />
          <span title={activeTopics.length >= limits.maxActiveTopicsPerProject ? `Достигнут лимит: ${limits.maxActiveTopicsPerProject} активных тем. Архивируйте или удалите тему` : undefined}>
            <Button size="sm" disabled={activeTopics.length >= limits.maxActiveTopicsPerProject} onClick={() => { setTopicError(null); setNewTopic(""); }}>+ Новая тема</Button>
          </span>
        </div>
        {activeTopics.length >= limits.maxActiveTopicsPerProject && <div className="prj-pad prj-hint">Достигнут лимит: {limits.maxActiveTopicsPerProject} активных тем. Архивируйте или удалите тему.</div>}
        {activeTopics.length === 0 && <div className="prj-pad prj-muted">Тем пока нет. Создайте первую тему проекта.</div>}
        {activeTopics.map((t) => (
          <div className="prj-row" key={t.id}>
            <button className="prj-link" onClick={() => ctx.navigate(`/chat/${t.id}`)}>{t.title}</button>
            {edit && <button className="btn sm prj-iconbtn prj-iconbtn-danger" title="Удалить тему" aria-label="Удалить тему" onClick={() => setDeletingTopic(t)}><Icon name="trash" size={15} /></button>}
          </div>
        ))}
        {archivedTopics.length > 0 && (
          <>
            <button className="prj-arch" onClick={() => setArchiveOpen((v) => !v)}>{archiveOpen ? "▾" : "▸"} Архив ({archivedTopics.length})</button>
            {archiveOpen && archivedTopics.map((t) => (
              <div className="prj-row prj-arch-row" key={t.id}>
                <button className="prj-link" onClick={() => ctx.navigate(`/chat/${t.id}`)}>{t.title}</button>
                {edit && <button className="btn sm prj-iconbtn prj-iconbtn-danger" title="Удалить тему" aria-label="Удалить тему" onClick={() => setDeletingTopic(t)}><Icon name="trash" size={15} /></button>}
              </div>
            ))}
          </>
        )}
      </section>

      {newTopic !== null && (
        <Modal title="Новая тема" onClose={() => setNewTopic(null)} footer={<><Button onClick={() => setNewTopic(null)}>Отмена</Button><Button variant="primary" onClick={() => void createTopic()}>Создать</Button></>}>
          <label className="prj-label">Название темы</label>
          <input className="prj-input prj-w100" autoFocus value={newTopic} maxLength={120} onChange={(e) => setNewTopic(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void createTopic(); }} />
          {topicError && <p className="prj-error">{topicError}</p>}
        </Modal>
      )}

      {deletingTopic && (
        <Modal title={`Удалить тему «${deletingTopic.title}»?`} onClose={() => setDeletingTopic(null)} footer={<>
          <Button onClick={() => setDeletingTopic(null)}>Отмена</Button>
          <Button variant="danger" onClick={() => { const t = deletingTopic; setDeletingTopic(null); void removeTopic(t.id); }}>Удалить</Button>
        </>}>
          <p>Тема и переписка будут скрыты и больше не откроются. Файлы и память проекта останутся.</p>
          {deletingTopic.busy && <p className="prj-muted">Ответ агента будет остановлен.</p>}
        </Modal>
      )}

      {confirmDelete && (
        <Modal title={`Удалить проект «${project.name}»?`} onClose={() => setConfirmDelete(false)} footer={<><Button onClick={() => setConfirmDelete(false)}>Отмена</Button><Button variant="danger" disabled={fileCount > 0 && deleteName !== project.name} onClick={() => void removeProject()}>Удалить</Button></>}>
          <p>Будут удалены {topics.length} тем, {fileCount} файлов, память и инструкции проекта. Действие необратимо.</p>
          <p className="prj-warn">Файлы в S3 будут удалены. Файлы на компьютере останутся.</p>
          {fileCount > 0 && <><label className="prj-label">Введите название проекта</label><input className="prj-input prj-w100" value={deleteName} onChange={(e) => setDeleteName(e.target.value)} /></>}
        </Modal>
      )}

      {unsavedExit && (
        <Modal title="Отменить изменение названия?" onClose={() => setUnsavedExit(false)} footer={<><Button onClick={() => setUnsavedExit(false)}>Продолжить редактирование</Button><Button variant="primary" onClick={() => { setUnsavedExit(false); setEdit(false); setNameDraft(project.name); }}>Отменить изменение</Button></>}>
          <p className="prj-muted">Несохранённое название проекта будет потеряно.</p>
        </Modal>
      )}
    </main>
  );
}

function InstructionsTab({ ctx, project, onProject }: { ctx: PluginHostContext; project: Project; onProject: (p: Project) => void }) {
  const [text, setText] = useState(project.instructions ?? "");
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dirty = text !== (project.instructions ?? "");

  useEffect(() => { setText(project.instructions ?? ""); }, [project.instructions]);

  async function save() {
    setError(null);
    setSaved(null);
    try {
      const p = await pluginCall<Project>(ctx, "PATCH", `/projects/${project.id}`, { instructions: text });
      onProject(p);
      setSaved("Инструкции сохранены");
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "save_failed");
    }
  }

  return (
    <div className="prj-pad">
      <p className="prj-muted">Эти инструкции получает каждая тема проекта. Опишите тон, правила и рамки работы.</p>
      <textarea className="prj-textarea" maxLength={8000} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="prj-row prj-row-plain">
        <span className="prj-muted">{text.length} / 8000</span>
        <span className="prj-grow" />
        {saved && <span className="prj-ok">{saved}</span>}
        {error && <span className="prj-error">{error}</span>}
        <Button variant="primary" size="sm" disabled={!dirty} onClick={() => void save()}>Сохранить</Button>
      </div>
    </div>
  );
}

function MemoryTab({ ctx, project, onProject }: { ctx: PluginHostContext; project: Project; onProject: (p: Project) => void }) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Fact[]>([]);
  const [total, setTotal] = useState(0);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Fact | "new" | null>(null);
  const [draft, setDraft] = useState("");
  const [pinnedDraft, setPinnedDraft] = useState(false);
  const [deleting, setDeleting] = useState<Fact | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (q: string) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: "100" });
      if (q.trim()) params.set("q", q.trim());
      const res = await pluginCall<FactPage>(ctx, "GET", `/projects/${project.id}/memory?${params}`);
      setItems(res.items);
      setTotal(res.total);
      setSearched(Boolean(q.trim()));
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "load_failed");
    } finally {
      setLoading(false);
    }
  }, [ctx.apiFetch, ctx.admin, project.id]);

  useEffect(() => {
    const timer = setTimeout(() => { void load(query); }, 180);
    return () => clearTimeout(timer);
  }, [query, load]);

  function openNew() {
    setDraft("");
    setPinnedDraft(false);
    setError(null);
    setEditing("new");
  }

  function openEdit(f: Fact) {
    setDraft(f.text);
    setPinnedDraft(f.pinned);
    setError(null);
    setEditing(f);
  }

  async function saveFact() {
    if (!editing) return;
    setError(null);
    try {
      if (editing === "new") {
        const created = await pluginCall<Fact>(ctx, "POST", `/projects/${project.id}/memory`, { text: draft });
        if (pinnedDraft) {
          await pluginCall(ctx, "PUT", `/projects/${project.id}/memory/${created.id}/pin`);
        }
      } else {
        await pluginCall<Fact>(ctx, "PATCH", `/projects/${project.id}/memory/${editing.id}`, { text: draft, version: editing.version });
        if (pinnedDraft !== editing.pinned) {
          await pluginCall(ctx, pinnedDraft ? "PUT" : "DELETE", `/projects/${project.id}/memory/${editing.id}/pin`);
        }
      }
      setEditing(null);
      await load(query);
      const p = await pluginCall<Project>(ctx, "GET", `/projects/${project.id}`);
      onProject(p);
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "save_failed");
    }
  }

  async function removeFact() {
    if (!deleting) return;
    try {
      await pluginCall(ctx, "DELETE", `/projects/${project.id}/memory/${deleting.id}`);
      setDeleting(null);
      await load(query);
      const p = await pluginCall<Project>(ctx, "GET", `/projects/${project.id}`);
      onProject(p);
    } catch (e) { setError(e instanceof ApiError ? e.code : "delete_failed"); }
  }

  const factRow = (f: Fact) => (
    <div key={f.id} className="memrow">
      <div>
        {f.pinned && <><Icon name="pin" size={14} className="muted" />{" "}</>}
        {f.text}
        <div className="small muted">
          <span>{f.createdByKind === "agent" ? "Агент" : "Пользователь"}</span>
          {f.updatedByKind !== f.createdByKind && <span> · изменён {f.updatedByKind === "agent" ? "агентом" : "пользователем"}</span>}
          {f.sourceConversationId && (
            f.sourceAvailable ? (
              <> · <button className="textbtn" onClick={() => ctx.navigate(`/chat/${f.sourceConversationId}`)}>тема-источник</button></>
            ) : (
              <span> · Источник удалён</span>
            )
          )}
        </div>
      </div>
      <span className="small muted when">{formatDate(f.updatedAt)}</span>
      <span className="row" style={{ gap: 4 }}>
        <button className="iconbtn" aria-label="Изменить" title="Изменить" onClick={() => openEdit(f)}><Icon name="edit" size={16} /></button>
        <button className="iconbtn" aria-label="Удалить" title="Удалить" onClick={() => setDeleting(f)}><Icon name="trash" size={16} /></button>
      </span>
    </div>
  );

  return (
    <div className="prj-pad prj-memory">
      <div className="ctlrow prj-memory-tools">
        <div className="search">
          <Icon name="search" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Поиск по фактам проекта" aria-label="Поиск по фактам проекта" />
        </div>
        {searched && <span className="small muted">Найдено: {total}</span>}
        <span className="grow" />
        <Button variant="primary" onClick={openNew}><Icon name="plus" size={15} />Добавить факт</Button>
      </div>
      {error && !editing && <p className="prj-error">{error}</p>}
      <div className="prj-memory-body">
        {loading ? <Loading /> : items.length === 0 ? (
          <Empty icon="brain" title={searched ? "Ничего не найдено" : "В памяти проекта пока нет фактов"}>
            {!searched ? "Агент и вы можете сохранять здесь решения и договорённости, общие для всех тем" : (
              <div style={{ marginTop: 12 }}><Button size="sm" onClick={() => setQuery("")}>Очистить запрос</Button></div>
            )}
          </Empty>
        ) : items.map(factRow)}
      </div>

      {editing && (
        <Modal title={editing === "new" ? "Новый факт" : "Изменить факт"} onClose={() => setEditing(null)} footer={<><Button variant="ghost" onClick={() => setEditing(null)}>Отмена</Button><Button variant="primary" disabled={!draft.trim()} onClick={() => void saveFact()}>Сохранить</Button></>}>
          <textarea className="inp" rows={4} maxLength={1000} autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Текст факта" />
          <div style={{ marginTop: 10 }}>
            <Checkbox checked={pinnedDraft} onChange={setPinnedDraft} label="Всегда учитывать" />
          </div>
          <div className="prj-muted prj-small" style={{ marginTop: 6 }}>{draft.length} / 1000</div>
          {error && <div className="err-text" style={{ marginTop: 6 }}>{error}</div>}
        </Modal>
      )}
      {deleting && (
        <Modal title="Удалить факт?" onClose={() => setDeleting(null)} footer={<><Button variant="ghost" onClick={() => setDeleting(null)}>Отмена</Button><Button variant="danger" onClick={() => void removeFact()}>Удалить</Button></>}>
          <p>Факт исчезнет из памяти проекта и поиска агента.</p>
        </Modal>
      )}
    </div>
  );
}

function FilesTab({
  ctx, project, limits, onProject, onFileCount, syncStatus, syncStatusError, mountError, reloadSignal,
  onSyncStatus, onSyncError, onMountError, onSyncTriggered, onSyncAbort, onSyncStop,
}: {
  ctx: PluginHostContext; project: Project; limits: Limits; onProject: (p: Project) => void; onFileCount: (n: number) => void;
  syncStatus: string | null; syncStatusError: boolean; mountError: string | null; reloadSignal: number;
  onSyncStatus: (status: string | null) => void; onSyncError: (error: boolean) => void;
  onMountError: (error: string | null) => void;
  onSyncTriggered: () => void; onSyncAbort: () => Promise<void>; onSyncStop: () => void;
}) {
  const [reload, setReload] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [mountOpen, setMountOpen] = useState(false);
  const [viewing, setViewing] = useState<ChatAttachment | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const supportsFs = typeof window !== "undefined" && "showDirectoryPicker" in window;
  const office = Boolean(ctx.previewOffice);
  const mounted = project.mount.status !== "none";

  async function syncNow() {
    onMountError(null);
    onSyncError(false);
    try {
      const handle = await loadHandle(project.id);
      if (!handle) throw new Error("handle_missing");
      const mode = project.mount.mode === "full_access" ? "readwrite" : "read";
      if (!(await ensurePermission(handle, mode, true))) throw new Error("permission_lost");
      onSyncStatus("Синхронизация…");
      onSyncTriggered();
    } catch (e) {
      const code = e instanceof Error ? e.message : "sync_failed";
      onMountError(code);
      if (code !== "permission_lost") onSyncStatus(null);
    }
  }

  const loadLevel = useCallback(async (path: string): Promise<FileTreeItem[]> => {
    const params = new URLSearchParams({ path, showHidden: String(hidden) });
    if (query.trim()) params.set("q", query.trim());
    const page = await call<TreePage>(ctx, "GET", `${CORE_FILES}/${project.id}/tree?${params}`);
    if (path === "") onFileCount(page.totalFiles);
    return page.items.map((f: FileEntry) => ({
      path: f.path, name: f.name, isDir: f.isDir, size: f.size,
      files: f.children?.length, modifiedAt: f.updatedAt, readOnly: f.readonlyForAgent,
    }));
  }, [ctx.apiFetch, project.id, hidden, query, onFileCount]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    try {
      for (const file of Array.from(files)) {
        const res = await ctx.apiFetch(`${CORE_FILES}/${project.id}/content?path=${encodeURIComponent(file.name)}&source=web`, {
          method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" },
        });
        if (!res.ok) {
          const data = await res.json().catch(() => undefined);
          throw new Error(data?.error?.code ?? `upload_${res.status}`);
        }
      }
      setReload((v) => v + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "upload_failed"); }
  }

  async function remove(path: string) {
    try {
      const res = await ctx.apiFetch(`${CORE_FILES}/${project.id}/content?path=${encodeURIComponent(path)}&source=web`, { method: "DELETE" });
      if (!res.ok) throw new Error("delete_failed");
      setReload((v) => v + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "delete_failed"); }
  }

  async function download(path: string) {
    const res = await ctx.apiFetch(`${CORE_FILES}/${project.id}/content?path=${encodeURIComponent(path)}`);
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = path.split("/").pop() ?? "file"; a.click();
    URL.revokeObjectURL(url);
  }

  async function stopMount() {
    try {
      await onSyncAbort();
      await pluginCall(ctx, "DELETE", `/projects/${project.id}/mount`);
      onSyncStop();
      onSyncStatus(null);
      onSyncError(false);
      await clearSnapshot(project.id);
      onProject(await pluginCall<Project>(ctx, "GET", `/projects/${project.id}`));
      setReload((v) => v + 1);
    } catch (e) { onMountError(e instanceof ApiError ? e.code : "unmount_failed"); }
  }

  async function switchMode() {
    const next = project.mount.mode === "full_access" ? "read_only" : "full_access";
    if (next === "full_access" && !window.confirm("Агент сможет изменять, переименовывать, перемещать и удалять файлы на вашем компьютере. Продолжить?")) return;
    try {
      await onSyncAbort();
      await pluginCall(ctx, "PATCH", `/projects/${project.id}/mount/mode`, { mode: next, confirmFullAccess: next === "full_access" });
      onProject(await pluginCall<Project>(ctx, "GET", `/projects/${project.id}`));
      setReload((v) => v + 1);
    } catch (e) { onMountError(e instanceof ApiError ? e.code : "mode_failed"); }
  }

  function attachmentFor(item: FileTreeItem): ChatAttachment {
    const href = ctx.apiUrl(`${CORE_FILES}/${project.id}/content?path=${encodeURIComponent(item.path)}`);
    return { id: item.path, fileName: item.name, href, size: item.size };
  }

  async function loadFile(a: ChatAttachment): Promise<Blob> {
    const res = await ctx.apiFetch(`${CORE_FILES}/${project.id}/content?path=${encodeURIComponent(a.id)}`);
    if (!res.ok) throw new Error(`preview_${res.status}`);
    return res.blob();
  }

  return (
    <div>
      <div className="prj-toolbar">
        <input className="prj-input prj-grow" placeholder="Поиск по имени и пути" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Switch on={hidden} onChange={setHidden} label="Скрытые" />
        {!mounted && (
          <>
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => void upload(e.target.files)} />
            <Button size="sm" onClick={() => fileInput.current?.click()}><Icon name="upload" size={14} />Загрузить</Button>
            {supportsFs ? (
              <span title={!limits.mountingEnabled ? "Монтирование отключено администратором" : undefined}>
                <Button size="sm" disabled={!limits.mountingEnabled} onClick={() => { onMountError(null); setMountOpen(true); }}>
                  <Icon name="plug" size={14} />Подключить папку
                </Button>
              </span>
            ) : (
              <span title="Браузер не поддерживает доступ к папкам компьютера. Загрузите файлы вручную">
                <Button size="sm" disabled><Icon name="plug" size={14} />Подключить папку</Button>
              </span>
            )}
          </>
        )}
      </div>
      <MountBanner mount={project.mount} limits={limits} onStop={() => void stopMount()} onSync={() => void syncNow()} onSwitchMode={() => void switchMode()} syncStatus={syncStatus} syncStatusError={syncStatusError} error={mountError} />
      {error && <p className="prj-error prj-pad">{error}</p>}
      <FileTree
        load={loadLevel}
        reloadKey={`${reload}|${reloadSignal}|${hidden}|${query}`}
        empty={<div className="prj-pad prj-muted">Загрузите файлы или подключите папку с компьютера, чтобы агент работал с ними во всех темах проекта</div>}
        actions={(item) => {
          if (item.isDir) return null;
          const kind = previewKind({ fileName: item.name }, office);
          return (
            <span className="prj-file-actions">
              {kind && (
                <button className="iconbtn" title="Открыть" aria-label={`Открыть ${item.name}`} onClick={() => setViewing(attachmentFor(item))}>
                  <Icon name={previewIcon(kind)} size={15} />
                </button>
              )}
              <button className="iconbtn" title="Скачать" aria-label={`Скачать ${item.name}`} onClick={() => void download(item.path)}>
                <Icon name="download" size={15} />
              </button>
              {!item.readOnly ? (
                <button className="iconbtn" title="Удалить" aria-label={`Удалить ${item.name}`} onClick={() => void remove(item.path)}>
                  <Icon name="trash" size={15} />
                </button>
              ) : (
                <span title="Удалите файл на компьютере">
                  <button className="iconbtn" disabled aria-label={`Удалить ${item.name}`}><Icon name="trash" size={15} /></button>
                </span>
              )}
            </span>
          );
        }}
      />
      {viewing && (
        <AttachmentPreview
          a={viewing}
          load={loadFile}
          loadPreview={office ? (a) => loadProjectOfficePreview(ctx, project.id, a.id, a.fileName) : undefined}
          onClose={() => setViewing(null)}
        />
      )}
      {mountOpen && <MountModal ctx={ctx} project={project} fullAccessEnabled={limits.fullAccessEnabled} onClose={() => setMountOpen(false)} onStarted={() => {
        setMountOpen(false);
        void pluginCall<Project>(ctx, "GET", `/projects/${project.id}`)
          .then((p) => { onProject(p); setReload((v) => v + 1); })
          .catch((e) => onMountError(e instanceof ApiError ? e.code : "mount_failed"));
      }} />}
    </div>
  );
}

/** A periodic sync with nothing new must not remount the file tree: that would flash the list. */
function syncChanged(res: SyncResult): boolean {
  return res.uploaded + res.downloaded + res.conflicts + res.deleted > 0;
}

function progressText(p: SyncProgress): string {
  const total = p.total !== undefined ? ` из ${p.total}` : "";
  switch (p.phase) {
    case "scan": return `Сканирование файлов… ${p.done}`;
    case "remote": return `Список файлов проекта… ${p.done}`;
    case "changes": return "Проверка изменений…";
    case "upload": return `Синхронизация: загрузка ${p.done}${total}`;
    case "download": return `Синхронизация: скачивание ${p.done}${total}`;
    case "delete": return `Синхронизация: удаление ${p.done}${total}`;
  }
}

function MountBanner({ mount, limits, onStop, onSync, onSwitchMode, syncStatus, syncStatusError, error }: {
  mount: Mount; limits: Limits; onStop: () => void; onSync: () => void; onSwitchMode: () => void;
  syncStatus: string | null; syncStatusError: boolean; error: string | null;
}) {
  if (mount.status === "none" && !error && !syncStatus) return null;
  const canSync = mount.status !== "none" && mount.status !== "paused_by_admin" && limits.mountingEnabled;
  const canSwitch = mount.status !== "none" && limits.mountingEnabled && (mount.mode === "full_access" || limits.fullAccessEnabled);
  return (
    <div className="prj-banner">
      <div className="prj-banner-info">
        <div className="prj-banner-line">
          <b>Монтирование:</b> {mount.status === "active" ? "Активно" : mount.status === "paused_by_admin" ? "Приостановлено администратором" : mount.status}
          {mount.mode === "full_access" ? " · полный доступ" : " · только чтение"}
        </div>
        {syncStatus && <span className={syncStatusError ? "prj-error" : "prj-muted"}>{syncStatus}</span>}
      </div>
      <div className="prj-banner-actions">
        {canSync && <Button size="sm" onClick={onSync}>Синхронизировать</Button>}
        {canSwitch && <Button size="sm" onClick={onSwitchMode}>{mount.mode === "full_access" ? "Только чтение" : "Полный доступ"}</Button>}
        {mount.status !== "none" && <Button size="sm" onClick={onStop}>Отмонтировать</Button>}
        {error && <span className="prj-error">{error}</span>}
      </div>
    </div>
  );
}

function MountModal({ ctx, project, fullAccessEnabled, onClose, onStarted }: {
  ctx: PluginHostContext; project: Project; fullAccessEnabled: boolean; onClose: () => void; onStarted: () => void;
}) {
  const [mode, setMode] = useState<"read_only" | "full_access">("read_only");
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingHandle = useRef<DirHandle | null>(null);

  useEffect(() => {
    if (!fullAccessEnabled) {
      setMode("read_only");
      setConfirm(false);
    }
  }, [fullAccessEnabled]);

  async function pick() {
    setError(null);
    setBusy(true);
    try {
      const picker = (window as unknown as { showDirectoryPicker?: (opts?: { mode?: string }) => Promise<unknown> }).showDirectoryPicker;
      if (!picker) throw new Error("fs_unsupported");
      const handle = await picker({ mode: mode === "full_access" ? "readwrite" : "read" }) as DirHandle;
      pendingHandle.current = handle;
      const clientId = localStorage.getItem("prj-sync-client") ?? crypto.randomUUID();
      localStorage.setItem("prj-sync-client", clientId);
      await pluginCall(ctx, "PUT", `/projects/${project.id}/mount`, {
        clientId, mode, confirmFullAccess: mode === "full_access" ? confirm : false,
      });
      await saveHandle(project.id, handle);
      await clearSnapshot(project.id);
      pendingHandle.current = null;
      // The modal closes now; the scheduled background sync shows progress and
      // keeps the page responsive even for a very large directory.
      onStarted();
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      if (e instanceof ApiError && e.code === "mount_conflicts") {
        setError("Есть файлы с одинаковыми путями. Выберите «Оставить обе версии», чтобы продолжить.");
      } else {
        setError(e instanceof ApiError ? e.code : e instanceof Error ? e.message : "mount_failed");
      }
    } finally { setBusy(false); }
  }

  async function keepBoth() {
    setError(null);
    setBusy(true);
    const clientId = localStorage.getItem("prj-sync-client") ?? crypto.randomUUID();
    localStorage.setItem("prj-sync-client", clientId);
    try {
      await pluginCall(ctx, "PUT", `/projects/${project.id}/mount`, { clientId, mode, keepBothOnConflict: true, confirmFullAccess: mode === "full_access" ? confirm : false });
      if (pendingHandle.current) {
        await saveHandle(project.id, pendingHandle.current);
        pendingHandle.current = null;
      }
      await clearSnapshot(project.id);
      onStarted();
    } catch (e) { setError(e instanceof ApiError ? e.code : "mount_failed"); }
    finally { setBusy(false); }
  }

  return (
    <Modal title="Подключить папку компьютера" onClose={onClose} footer={<><Button onClick={onClose}>Отмена</Button><Button variant="primary" disabled={busy || (mode === "full_access" && !confirm)} onClick={() => void pick()}>Выбрать папку</Button></>}>
      <p className="prj-muted">Файлы будут синхронизироваться с проектом, пока открыта эта вкладка.</p>
      <label className={`prj-opt${mode === "read_only" ? " on" : ""}`}>
        <input type="radio" checked={mode === "read_only"} onChange={() => setMode("read_only")} />
        <span><b>Только чтение</b><br /><span className="prj-muted">Файлы с компьютера защищены от изменений агентом. Новые файлы агента и загруженные в вебе можно менять.</span></span>
      </label>
      <label className={`prj-opt${mode === "full_access" ? " on" : ""}${!fullAccessEnabled ? " prj-opt-off" : ""}`}>
        <input type="radio" disabled={!fullAccessEnabled} checked={mode === "full_access"} onChange={() => setMode("full_access")} />
        <span>
          <b>Полный доступ</b>{!fullAccessEnabled && <span className="prj-muted"> · Отключено администратором</span>}<br />
          <span className="prj-muted">Агент сможет изменять, переименовывать, перемещать и удалять файлы на вашем компьютере.</span>
        </span>
      </label>
      {fullAccessEnabled && mode === "full_access" && (
        <>
          <p className="prj-warn">Изменения синхронизируются в обе стороны, включая удаление файлов на компьютере.</p>
          <Switch on={confirm} onChange={setConfirm} label="Понимаю, что агент сможет менять файлы на компьютере" />
        </>
      )}
      {error && <p className="prj-error">{error} {error.includes("одинаковыми") && <Button size="sm" onClick={() => void keepBoth()}>Оставить обе версии</Button>}</p>}
    </Modal>
  );
}
