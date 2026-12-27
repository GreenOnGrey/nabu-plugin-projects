import type { OfficePreview } from "@green-on-grey/ui-kit/chat";
import type { PluginHostContext } from "./api";

type Reason = Extract<OfficePreview, { state: "error" }>["reason"];
const REASONS: Reason[] = ["too_large", "timeout", "broken", "busy"];

interface PreviewSheets {
  sheets: {
    name: string;
    rows: number;
    cols: number;
    cells: { v?: string; n?: number; f?: string }[][];
    merges: string[];
  }[];
}

/** The preview of a project document or spreadsheet through the host preview endpoint. */
export async function loadProjectOfficePreview(
  ctx: PluginHostContext, projectId: string, path: string, fileName: string,
): Promise<OfficePreview> {
  const spacePath = `.projects/${projectId}/${path}`;
  const res = await ctx.apiFetch(`/api/v1/preview?path=${encodeURIComponent(spacePath)}`);
  if (res.status === 202) return { state: "pending" };
  if (res.status === 422) {
    const data = await res.json().catch(() => null) as {
      error?: { code?: string; details?: { reason?: string; limitMb?: number } };
    } | null;
    if (data?.error?.code === "preview_unavailable") {
      const reason = data.error.details?.reason as Reason;
      const limitMb = Number(data.error.details?.limitMb);
      return {
        state: "error",
        reason: REASONS.includes(reason) ? reason : "broken",
        limitMb: Number.isFinite(limitMb) ? limitMb : undefined,
      };
    }
  }
  if (!res.ok) throw new Error(`preview_${res.status}`);
  if ((res.headers.get("Content-Type") ?? "").startsWith("application/json")) {
    const body = (await res.json()) as PreviewSheets;
    return {
      state: "sheet",
      sheets: body.sheets.map(({ name, rows, cols, cells, merges }) => ({ name, rows, cols, cells, merges })),
    };
  }
  const [shown, total] = (res.headers.get("X-Preview-Pages") ?? "0/?").split("/");
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1);
  return {
    state: "doc",
    blob: await res.blob(),
    shown: Number(shown) || 0,
    total: total === "?" ? null : Number(total) || null,
    from: ext.toUpperCase(),
  };
}
