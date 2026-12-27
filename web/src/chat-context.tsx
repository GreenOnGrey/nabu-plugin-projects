import { useEffect, useState } from "react";
import { pluginCall, type PluginHostContext, type Project } from "./api";
import { projectTitle } from "./lib";

type ChatContextProps = PluginHostContext & { conversationId?: string; projectId?: string | null };

export default function ChatContext(ctx: ChatContextProps) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!ctx.projectId) { setName(null); return; }
    let alive = true;
    pluginCall<Project>(ctx, "GET", `/projects/${ctx.projectId}`)
      .then((p) => { if (alive) setName(projectTitle(p)); })
      .catch(() => { if (alive) setName(null); });
    return () => { alive = false; };
  }, [ctx.apiFetch, ctx.projectId]);
  if (!ctx.projectId || !name) return null;
  return <button className="prj-context" onClick={() => ctx.navigate(`/plugins/projects/${ctx.projectId}`)}>Проект: {name}</button>;
}
