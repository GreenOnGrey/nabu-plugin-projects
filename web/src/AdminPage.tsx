import { useCallback, useEffect, useState } from "react";
import { Button, Empty, Loading } from "@green-on-grey/ui-kit";
import { ApiError, formatBytes, formatDate, pluginCall, type PluginHostContext, type Settings, type Stats } from "./api";

export default function AdminPage({ ctx }: { ctx: PluginHostContext }) {
  const [tab, setTab] = useState<"settings" | "stats">("settings");
  return (
    <div className="prj-admin-page">
      <h2 style={{ margin: 0 }}>Проекты</h2>
      <p className="lead">Лимиты проектов, доступность монтирования и статистика по дням.</p>
      <div className="prj-tabs prj-admin-tabs" role="tablist">
        <button role="tab" aria-selected={tab === "settings"} className={tab === "settings" ? "on" : ""} onClick={() => setTab("settings")}>Настройки</button>
        <button role="tab" aria-selected={tab === "stats"} className={tab === "stats" ? "on" : ""} onClick={() => setTab("stats")}>Статистика</button>
      </div>
      {tab === "settings" ? <SettingsTab ctx={ctx} /> : <StatsTab ctx={ctx} />}
    </div>
  );
}

function SettingsTab({ ctx }: { ctx: PluginHostContext }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    pluginCall<Settings>(ctx, "GET", "/settings").then(setSettings).catch((e) => setError(e instanceof ApiError ? e.code : "load_failed"));
  }, [ctx]);

  async function save() {
    if (!settings) return;
    setSaving(true); setError(null); setSaved(false);
    try {
      const next = await pluginCall<Settings>(ctx, "PUT", "/settings", settings);
      setSettings(next); setSaved(true);
    } catch (e) { setError(e instanceof ApiError ? e.code : "save_failed"); }
    finally { setSaving(false); }
  }

  if (error && !settings) return <Empty icon="box" title="Настройки недоступны" />;
  if (!settings) return <Loading />;

  return (
    <section className="prj-panel">
      <label className="prj-label">Максимум проектов</label>
      <input className="prj-input" type="number" min={1} max={200} value={settings.maxProjects} onChange={(e) => setSettings({ ...settings, maxProjects: Number(e.target.value) })} />
      <p className="prj-hint">От 1 до 200. Снижение не удаляет существующие проекты.</p>
      <label className="prj-label">Максимум активных тем в проекте</label>
      <input className="prj-input" type="number" min={1} max={100} value={settings.maxActiveTopicsPerProject} onChange={(e) => setSettings({ ...settings, maxActiveTopicsPerProject: Number(e.target.value) })} />
      <p className="prj-hint">От 1 до 100. Архивные темы не считаются.</p>
      <label className="prj-check prj-check-block"><input type="checkbox" checked={settings.mountingEnabled} onChange={(e) => setSettings({ ...settings, mountingEnabled: e.target.checked })} /><span><b>Монтирование доступно</b><br /><span className="prj-hint">Выключение приостанавливает синхронизацию, файлы и привязка сохраняются.</span></span></label>
      <label className="prj-check prj-check-block"><input type="checkbox" checked={settings.fullAccessEnabled} onChange={(e) => setSettings({ ...settings, fullAccessEnabled: e.target.checked })} /><span><b>Полный доступ доступен</b><br /><span className="prj-hint">Выключено по умолчанию. Активные полные монтирования требуют переключения в чтение или отмонтирования.</span></span></label>
      <div className="prj-row prj-row-plain">
        <Button variant="primary" disabled={saving} onClick={() => void save()}>Сохранить</Button>
        {saved && <span className="prj-ok">Настройки сохранены</span>}
        {error && <span className="prj-error">{error}</span>}
      </div>
    </section>
  );
}

function StatsTab({ ctx }: { ctx: PluginHostContext }) {
  const [days, setDays] = useState(30);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (d: number) => {
    setLoading(true); setError(null);
    try {
      setStats(await pluginCall<Stats>(ctx, "GET", `/stats?days=${d}`));
    } catch (e) { setError(e instanceof ApiError ? e.code : "stats_unavailable"); }
    finally { setLoading(false); }
  }, [ctx]);

  useEffect(() => { void load(days); }, [days, load]);

  const maxProjects = Math.max(1, ...(stats?.points.map((p) => p.projectsCount) ?? [1]), stats?.current.projectsCount ?? 0);
  const maxBytes = Math.max(1, ...(stats?.points.map((p) => p.bytesUsed) ?? [1]), stats?.current.bytesUsed ?? 0);
  const points = stats ? [...stats.points, stats.current] : [];

  return (
    <section>
      <div className="prj-row prj-row-plain prj-period">
        <span className="prj-muted">Период</span>
        {[30, 90, 365].map((d) => (
          <button key={d} className={`prj-period-btn${days === d ? " on" : ""}`} onClick={() => setDays(d)}>{d} дней</button>
        ))}
      </div>
      {loading ? <Loading /> : error ? (
        <div className="prj-pad"><p className="prj-error">{error}</p><Button size="sm" onClick={() => void load(days)}>Повторить</Button></div>
      ) : !stats ? <Empty icon="box" title="Данных пока нет" /> : (
        <>
          <div className="prj-kpis">
            <div className="prj-kpi"><b>{stats.current.projectsCount}</b><span>Проектов сейчас</span></div>
            <div className="prj-kpi"><b>{formatBytes(stats.current.bytesUsed)}</b><span>Занято файлами проектов</span></div>
          </div>
          <div className="prj-panel">
            <h3>Проекты по дням</h3>
            <svg viewBox="0 0 860 170" width="100%" height="170" role="img" aria-label="Проекты по дням">
              <path d="M40 145H840M40 105H840M40 65H840M40 25H840" stroke="var(--border)" strokeWidth="1" />
              {points.map((p, i) => {
                const step = points.length > 1 ? 720 / (points.length - 1) : 0;
                const h = Math.round((p.projectsCount / maxProjects) * 120);
                return <rect key={p.day} x={50 + i * step} y={145 - h} width={Math.max(4, Math.min(14, step * 0.6 || 14))} height={h} fill="var(--violet)" />;
              })}
            </svg>
          </div>
          <div className="prj-panel">
            <h3>Занято файлами проектов</h3>
            <svg viewBox="0 0 860 170" width="100%" height="170" role="img" aria-label="Занятый объём по дням">
              <path d="M40 145H840M40 105H840M40 65H840M40 25H840" stroke="var(--border)" strokeWidth="1" />
              <polyline fill="none" stroke="var(--violet)" strokeWidth="3" points={points.map((p, i) => {
                const step = points.length > 1 ? 720 / (points.length - 1) : 0;
                return `${50 + i * step},${145 - Math.round((p.bytesUsed / maxBytes) * 120)}`;
              }).join(" ")} />
            </svg>
          </div>
          <div className="prj-panel prj-panel-table">
            <h3>По пользователям</h3>
            <p className="prj-hint">На текущий момент · сортировка по числу проектов</p>
            <table className="prj-table">
              <thead><tr><th>Пользователь</th><th>Проекты</th><th>Активные темы</th><th>Занято</th><th>Последняя активность</th></tr></thead>
              <tbody>
                {stats.users.map((u) => (
                  <tr key={u.userId}>
                    <td>{u.email}</td><td>{u.projects}</td><td>{u.activeTopics}</td><td>{formatBytes(u.bytesUsed)}</td><td>{formatDate(u.lastActivityAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {stats.users.length === 0 && <p className="prj-pad prj-muted">Пользователей с проектами пока нет</p>}
          </div>
        </>
      )}
    </section>
  );
}
