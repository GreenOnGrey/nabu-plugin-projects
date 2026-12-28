import { useEffect, useState } from "react";
import { pluginCall, type PluginHostContext, type Project } from "./api";
import { projectTitle } from "./lib";
import { useProjectMountSync } from "./project-sync";

type ChatContextProps = PluginHostContext & { conversationId?: string; projectId?: string | null };

export default function ChatContext(ctx: ChatContextProps) {
  const [project, setProject] = useState<Project | null>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  useEffect(() => {
    if (!ctx.projectId) { setProject(null); return; }
    let alive = true;
    pluginCall<Project>(ctx, "GET", `/projects/${ctx.projectId}`)
      .then((p) => { if (alive) setProject(p); })
      .catch(() => { if (alive) setProject(null); });
    return () => { alive = false; };
  }, [ctx.apiFetch, ctx.projectId]);

  // Sync the mounted directory while the tab is in a chat of the project too,
  // so agent changes reach the computer without opening the project page.
  useProjectMountSync(ctx, project, {
    onOutcome: (outcome) => {
      if (outcome.leaseBusy) setSyncNote("Синхронизация идёт в другой вкладке");
      else if (outcome.permissionLost) setSyncNote("Нет доступа к каталогу");
      else if (outcome.result) setSyncNote(null);
    },
    onError: () => setSyncNote("Ошибка синхронизации"),
  });

  const name = project ? projectTitle(project) : null;
  if (!ctx.projectId || !name) return null;
  return <button className="prj-context" title={syncNote ?? undefined} onClick={() => ctx.navigate(`/plugins/projects/${ctx.projectId}`)}>Проект: {name}{syncNote ? ` · ${syncNote}` : ""}</button>;
}
