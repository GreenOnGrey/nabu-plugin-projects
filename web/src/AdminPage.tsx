import { useCallback, useEffect, useState } from "react";
import { Button, DatavizChart, Empty, Loading, Switch } from "@green-on-grey/ui-kit";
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
      <div className="prj-check-block">
        <Switch on={settings.mountingEnabled} onChange={(v) => setSettings({ ...settings, mountingEnabled: v })} label={<span><b>Монтирование доступно</b><br /><span className="prj-hint">Выключение приостанавливает синхронизацию, файлы и привязка сохраняются.</span></span>} />
      </div>
      <div className="prj-check-block">
        <Switch on={settings.fullAccessEnabled} onChange={(v) => setSettings({ ...settings, fullAccessEnabled: v })} label={<span><b>Полный доступ доступен</b><br /><span className="prj-hint">Выключено по умолчанию. Активные полные монтирования требуют переключения в чтение или отмонтирования.</span></span>} />
      </div>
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

  const points = stats ? [...stats.points, stats.current] : [];
  const labels = points.map((p) => dayLabel(p.day));
  const projectsSeries = [{ name: "Проектов", values: points.map((p) => p.projectsCount) }];
  const bytesSeries = [{ name: "Занято, МБ", values: points.map((p) => Math.round((p.bytesUsed / 1048576) * 100) / 100) }];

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
            <DatavizChart type="bar" height={220} ariaLabel="Проекты по дням" empty="Данных пока нет"
              spec={{ yAxis: "Проектов" }} data={{ labels, series: projectsSeries }} />
          </div>
          <div className="prj-panel">
            <h3>Занято файлами проектов</h3>
            <DatavizChart type="line" height={220} ariaLabel="Занято файлами проектов по дням" empty="Данных пока нет"
              spec={{ yAxis: "МБ" }} data={{ labels, series: bytesSeries }} />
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

function dayLabel(day: string): string {
  const [, month, date] = day.split("-");
  return month && date ? `${date}.${month}` : day;
}
